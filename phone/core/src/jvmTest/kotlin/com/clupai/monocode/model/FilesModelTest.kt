package com.clupai.monocode.model

import com.clupai.monocode.core.FileCache
import com.clupai.monocode.core.HostClient
import com.clupai.monocode.core.HostError
import com.clupai.monocode.core.HostFile
import com.clupai.monocode.core.HostJson
import com.clupai.monocode.core.MAX_FILE_BYTES
import com.clupai.monocode.core.Pairing
import com.clupai.monocode.core.RemoteAttachment
import com.clupai.monocode.core.WorkFolder
import com.clupai.monocode.core.relay.RelayPairing
import java.io.File
import kotlin.io.encoding.Base64
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.NonCancellable
import kotlinx.coroutines.async
import kotlinx.coroutines.awaitAll
import kotlinx.coroutines.awaitCancellation
import kotlinx.coroutines.delay
import kotlinx.coroutines.withContext
import kotlinx.coroutines.withTimeout
import kotlinx.io.files.Path
import kotlinx.serialization.encodeToString
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put
import org.junit.Assert.*
import org.junit.Rule
import org.junit.Test
import org.junit.rules.TemporaryFolder

class FilesModelTest
{
    @get:Rule val root = TemporaryFolder()
    private val files get() = File(root.root, "files")
    private val data = "abcΔ!".encodeToByteArray()

    private fun model(scope: CoroutineScope, hub: FakeHub, limit: Long = 200L * 1024 * 1024, client: HostClient = hub.host): FilesModel
    {
        hub.capabilities = listOf("files.asset")
        return FilesModel(client, scope, WorkFolder("p", "/work"), "s", FileCache(Path(root.root.path), maxBytes = limit))
    }

    private fun part(
        request: JsonObject,
        kind: String = "image",
        path: String = request.text("path"),
        name: String = path.substringAfterLast('/'),
        mime: String = "image/png",
        stamp: String = "v1",
        bytes: ByteArray = data,
        size: Long = bytes.size.toLong(),
        start: Int = request.text("offset").toInt(),
        end: Int = minOf(start + 3, bytes.size),
        encoded: String = Base64.encode(bytes, start, end),
    ) = buildJsonObject {
        put("path", path)
        put("name", name)
        put("mime", mime)
        put("kind", kind)
        put("stamp", stamp)
        put("size", size)
        put("offset", end)
        put("data", encoded)
    }.toString()

    private suspend fun FilesModel.opened(path: String): FileAsset
    {
        openLink(FileLink(path))
        until { state.value.file?.let { it.asset != null || it.problem != null } == true }
        val file = state.value.file!!
        return checkNotNull(file.asset) { file.problem.orEmpty() }
    }

    private val src = HostFile("src", "src", isDir = true)
    private val deep = HostFile("deep", "src/deep", isDir = true)
    private val readme = HostFile("a.txt", "a.txt")

    private val tree = mapOf("" to listOf(src, readme), "src" to listOf(deep), "src/deep" to emptyList())

    private fun hub(gate: CompletableDeferred<Unit>? = null, slow: String? = null) = FakeHub { method, params ->
        val path = params.text("path")
        if (path == slow) {
            withContext(NonCancellable) { gate?.await() }
        }
        when (method) {
            "files.list" -> HostJson.encodeToString(tree[path] ?: throw Refused("No such folder"))
            "files.read" -> if (path == "a.txt") HostJson.encodeToString("one\r\ntwo\n") else throw Refused("Too big")
            else -> throw Refused("not here")
        }
    }

    @Test fun foldersOpenAndUpGoesBack() = modelTest { scope ->
        val model = FilesModel(hub().host, scope, WorkFolder("p"))
        model.load()
        until { model.state.value.entries != null }
        model.open(src)
        assertNull(model.state.value.entries)
        until { model.state.value.entries != null }
        model.open(deep)
        until { model.state.value.entries != null }
        model.up()
        assertEquals("src", model.state.value.folder)
        model.up()
        assertEquals("", model.state.value.folder)
        model.up()
        assertEquals("", model.state.value.folder)
    }

    @Test fun demoAdvertisesFilesAndLinksToItsPicture() = modelTest { scope ->
        val host = demoMachine()
        assertTrue("files.asset" in host.describe().capabilities)
        val demo = FakePhoneModel()
        assertTrue("files.asset" in demo.host.value!!.capabilities)
        assertTrue(demo.session.value!!.blocks.any { "](sample.png)" in it.text })
        val model = FilesModel(host, scope, WorkFolder("p"), cache = FileCache(Path(root.root.path)))
        model.load()
        until { model.state.value.entries != null }
        val names = model.state.value.entries!!.map { it.name }
        assertTrue(names.containsAll(listOf("README.md", "core", "sample.png", "sample.html")))
        assertEquals(AssetKind.Html, model.opened("sample.html").kind)
        assertArrayEquals(demoIcon, File(model.sibling("sample.png")!!.path).readBytes())
    }

    @Test fun oldMachinesStillOpenEntriesButExplainChatLinks() = modelTest { scope ->
        val hub = hub()
        val model = FilesModel(hub.host, scope, WorkFolder("p"), cache = FileCache(Path(root.root.path)))
        model.openLink(FileLink("a.txt", 2))
        until { model.state.value.file?.problem != null }
        assertEquals("Update Clupiler on your computer to open this", model.state.value.file?.problem)
        assertNull(model.state.value.file?.request)
        assertTrue(hub.asked.isEmpty())
        model.open(readme)
        until { model.state.value.file?.lines != null }
        assertEquals("files.read", hub.asked.single().first)
    }

    @Test fun textUsesTheAssetProtocolAndDecodesAfterJoining() = modelTest { scope ->
        val hub = FakeHub { method, params ->
            check(method == "files.asset")
            val bytes = when (params.text("path")) {
                "empty" -> byteArrayOf()
                "large" -> ByteArray(1_048_577)
                else -> "abΔ\r\nline\n".encodeToByteArray()
            }
            part(params, "text", bytes = bytes, mime = "text/plain")
        }
        val model = model(scope, hub)
        model.openLink(FileLink("a.txt", 2))
        until { model.state.value.file?.lines != null }
        assertEquals(FileView("a.txt", listOf("abΔ", "line"), line = 2), model.state.value.file)
        model.open(HostFile("empty", "empty"))
        until { model.state.value.file?.lines != null }
        assertEquals(listOf(""), model.state.value.file?.lines)
        model.openLink(FileLink("large"))
        until { model.state.value.file?.problem != null }
        assertEquals("This file is too long to show here", model.state.value.file?.problem)
        assertEquals(askForFile("large"), model.state.value.file?.request)
        assertEquals(1, hub.asked.count { it.second.text("path") == "large" })
    }

    private val pdf = RemoteAttachment("f", "report.pdf", "application/pdf", "file", 6)

    private fun sent(scope: CoroutineScope, hub: FakeHub, limit: Long = 200L * 1024 * 1024): FilesModel
    {
        val model = model(scope, hub, limit)
        hub.capabilities = listOf("files.asset", "attachments.read", "attachments.files")
        return model
    }

    private suspend fun FilesModel.opened(file: RemoteAttachment): FileView
    {
        openAttachment(file)
        until { state.value.file?.let { it.asset != null || it.lines != null || it.problem != null } == true }
        return state.value.file!!
    }

    @Test fun sentFilesReportProgressAndShareTheFileCacheLimit() = modelTest { scope ->
        val gate = CompletableDeferred<Unit>()
        val hub = FakeHub { method, params ->
            if (method == "attachments.read" && params.text("offset") == "3") {
                gate.await()
            }
            part(params)
        }
        val model = sent(scope, hub, limit = 6)
        val old = File(model.opened("report.pdf").path)
        model.openAttachment(pdf)
        until { hub.calls("attachments.read").size == 2 }
        assertEquals(FileView("report.pdf", progress = 0.5f), model.state.value.file)
        assertFalse(old.exists())
        gate.complete(Unit)
        until { model.state.value.file?.asset != null }
        val asset = model.state.value.file!!.asset!!
        assertEquals(FileAsset(asset.path, AssetKind.Pdf, "application/pdf", 6), asset)
        assertEquals("report.pdf", File(asset.path).name)
        assertArrayEquals(data, File(asset.path).readBytes())
        assertEquals(asset, model.opened(pdf).asset)
        val reads = hub.calls("attachments.read")
        assertEquals(listOf("0", "3"), reads.map { it.text("offset") })
        for (request in reads) {
            assertEquals("s", request.text("sessionId"))
            assertEquals("f", request.text("id"))
            assertEquals("524288", request.text("limit"))
            assertFalse("path" in request || "name" in request)
        }
        model.close()
        until { !File(asset.path).exists() }
    }

    @Test fun sentTextIsJoinedBeforeDecodingAndAnEmptyFileStillNeedsARead() = modelTest { scope ->
        val hub = FakeHub { _, params ->
            val bytes = if (params.text("id") == "empty") byteArrayOf() else "abΔ\r\ny\n".encodeToByteArray()
            part(params, bytes = bytes)
        }
        val model = sent(scope, hub)
        val text = pdf.copy(name = "main.kt", mimeType = "application/octet-stream", size = 8)
        assertEquals(listOf("abΔ", "y"), model.opened(text).lines)
        assertEquals(listOf("abΔ", "y"), model.opened(text.copy(id = "other", name = "a", mimeType = "text/plain")).lines)
        assertEquals(listOf(""), model.opened(text.copy(id = "empty", size = 0)).lines)
        assertEquals("empty", hub.asked.last().second.text("id"))
    }

    @Test fun sentPagesHaveNoSiblingsAndUnknownFilesWaitForConsent() = modelTest { scope ->
        val hub = FakeHub { _, params -> part(params) }
        val model = sent(scope, hub)
        val svg = pdf.copy(name = "logo.svg", mimeType = "image/svg+xml", kind = "image")
        assertEquals(AssetKind.Html, model.opened(svg).asset?.kind)
        assertNull(model.sibling("sample.png"))
        assertTrue(hub.calls("files.asset").isEmpty())
        model.openAttachment(pdf.copy(id = "zip", name = "data.zip", mimeType = "application/zip"))
        until { model.state.value.file?.waiting == 6L }
        assertTrue(hub.asked.none { it.second.text("id") == "zip" })
        model.fetch()
        until { model.state.value.file?.asset != null }
        assertEquals(AssetKind.Other, model.state.value.file?.asset?.kind)
        assertEquals(askForFile("data.zip"), model.state.value.file?.request)
    }

    @Test fun aPageOpensAsAPageWhateverTypeItsSenderGaveIt() = modelTest { scope ->
        val model = sent(scope, FakeHub { _, params -> part(params) })
        for (type in listOf("text/plain", "application/octet-stream", "", "text/html; charset=utf-8", "image/svg+xml")) {
            val page = pdf.copy(id = "page$type", name = "mock.html", mimeType = type)
            assertEquals("text/html", model.opened(page).asset?.mime)
            assertEquals("image/svg+xml", model.opened(page.copy(id = "svg$type", name = "Logo.SVG")).asset?.mime)
        }
    }

    @Test fun aCopyThePhoneCannotDrawAsksForAnother() = modelTest { scope ->
        val model = sent(scope, FakeHub { _, params -> part(params) })
        val shown = model.opened(pdf)
        val asset = shown.asset!!
        model.cantShow(asset.copy(path = "/someone/else"), "Not this one")
        assertEquals(shown, model.state.value.file)
        model.cantShow(asset, "This PDF can't be shown here")
        val refused = model.state.value.file!!
        assertEquals("This PDF can't be shown here", refused.problem)
        assertEquals(askForFile(pdf.name), refused.request)
        assertEquals("Another app may still open it", asset, refused.asset)
        model.closeFile()
        model.cantShow(asset, "Too late")
        assertNull(model.state.value.file)
    }

    @Test fun attachmentLimitsIncludeTheLastByteAndClosingCancelsARead() = modelTest { scope ->
        val bytes = ("a".repeat(1_048_570) + "\ntail\n").encodeToByteArray()
        val hub = FakeHub { _, params ->
            val start = params.text("offset").toInt()
            if (params.text("id") == "large") {
                if (start > 0) {
                    awaitCancellation()
                }
                part(params, size = MAX_FILE_BYTES.toLong())
            } else {
                part(params, bytes = bytes, end = minOf(start + params.text("limit").toInt(), bytes.size))
            }
        }
        val model = sent(scope, hub)
        val text = pdf.copy(name = "notes.md", mimeType = "", size = bytes.size.toLong())
        assertEquals("tail", model.opened(text).lines?.last())
        model.openAttachment(pdf.copy(id = "large", size = MAX_FILE_BYTES.toLong()))
        until { model.state.value.file?.progress != null }
        assertTrue(files.walk().any { it.extension == "tmp" })
        model.closeFile()
        until { files.walk().none { it.extension == "tmp" } }
        assertNull(model.state.value.file)
    }

    @Test fun oldComputersOnlySendPictures() = modelTest { scope ->
        val hub = FakeHub { _, params -> part(params) }
        val model = model(scope, hub)
        hub.capabilities = listOf("attachments.read")
        assertEquals(FileView("report.pdf", problem = "Update Clupiler on your computer to open this"), model.opened(pdf))
        assertEquals("Update Clupiler on your computer to open this", model.opened(pdf.copy(name = "x.png")).problem)
        assertTrue(hub.asked.isEmpty())
        val picture = pdf.copy(name = "image.png", mimeType = "image/png", kind = "image")
        assertEquals(AssetKind.Image, model.opened(picture).asset?.kind)
        val drawing = picture.copy(id = "svg", name = "drawing.svg", mimeType = "image/svg+xml")
        assertEquals(AssetKind.Html, model.opened(drawing).asset?.kind)
    }

    @Test fun askOnlyWhenTheAgentCouldHelp() = modelTest { scope ->
        val hub = FakeHub { _, params ->
            when (params.text("id").ifEmpty { params.text("path") }) {
                "lost" -> throw HostError.Network("Offline")
                "gone" -> throw Refused("Missing")
                else -> part(params)
            }
        }
        val model = sent(scope, hub)
        for (id in listOf("gone", "lost")) {
            val file = model.opened(pdf.copy(id = id))
            assertNotNull(file.problem)
            assertEquals(if (id == "gone") askForFile(pdf.name) else null, file.request)
            model.openLink(FileLink(id))
            until { model.state.value.file?.problem != null }
            assertEquals(if (id == "gone") askForFile(id) else null, model.state.value.file?.request)
        }
        for (file in listOf(pdf.copy(size = MAX_FILE_BYTES + 1L),
            pdf.copy(name = "long.txt", mimeType = "text/plain", size = 1_048_577))) {
            val view = model.opened(file)
            assertNotNull(view.problem)
            assertEquals(askForFile(file.name), view.request)
        }
        assertEquals(4, hub.asked.size)
    }

    @Test fun invalidSentFilePartsLeaveNoCopy() = modelTest { scope ->
        val hub = FakeHub { _, params ->
            when (params.text("id")) {
                "stall" -> part(params, end = 0)
                "past" -> part(params, size = 6, end = 7, encoded = "")
                "length" -> part(params, encoded = "YQ==")
                "data" -> part(params, encoded = "####")
                "overlong" -> part(params, encoded = "a".repeat(700_000))
                else -> part(params, size = if (params.text("offset") == "0") 6 else 7)
            }
        }
        val model = sent(scope, hub)
        for (id in listOf("stall", "past", "length", "data", "overlong", "changed")) {
            val file = model.opened(pdf.copy(id = id))
            assertNotNull(file.problem)
            assertNull(file.request)
            assertFalse(files.walk().any { it.isFile })
        }
    }

    @Test fun imageReportsProgressAndReusesOnlyTheSameStamp() = modelTest { scope ->
        val gate = CompletableDeferred<Unit>()
        var version = "v1"
        val hub = FakeHub { _, params ->
            if (params.text("offset") != "0") {
                gate.await()
            }
            part(params, stamp = version)
        }
        val model = model(scope, hub)
        model.open(HostFile("file.png", "file.png"))
        assertNull(model.state.value.file?.progress)
        until { hub.asked.size == 2 }
        assertEquals(0.5f, model.state.value.file?.progress)
        assertTrue(files.walk().filter { it.isFile }.all { it.extension == "tmp" })
        gate.complete(Unit)
        until { model.state.value.file?.asset != null }
        val asset = model.state.value.file!!.asset!!
        val copy = File(asset.path)
        assertEquals(FileAsset(copy.path, AssetKind.Image, "image/png", 6), asset)
        assertEquals("file.png", copy.name)
        assertEquals(files, copy.parentFile.parentFile.parentFile)
        assertArrayEquals(data, copy.readBytes())
        val requests = hub.calls("files.asset")
        assertEquals(listOf("0", "3"), requests.map { it.text("offset") })
        assertEquals(listOf("", "v1"), requests.map { it.text("stamp") })
        for (request in requests) {
            assertEquals("524288", request.text("limit"))
            assertEquals("s", request.text("sessionId"))
            assertEquals("p", request.text("projectId"))
            assertEquals("/work", request.text("cwd"))
        }
        model.closeFile()
        assertEquals(asset, model.opened("file.png"))
        assertEquals(3, hub.asked.size)
        version = "v2"
        model.opened("file.png")
        assertEquals(5, hub.asked.size)
        model.close()
        until { !copy.parentFile.parentFile.exists() }
    }

    @Test fun exactlyOneMegabyteOfTextUsesRoundedParts() = modelTest { scope ->
        val bytes = ("a".repeat(1_048_570) + "\ntail\n").encodeToByteArray()
        val hub = FakeHub { _, params ->
            val start = params.text("offset").toInt()
            val count = params.text("limit").toInt() / 3 * 3
            part(params, "text", mime = "text/plain", bytes = bytes, end = minOf(start + count, bytes.size))
        }
        val model = model(scope, hub)
        model.open(readme)
        until { model.state.value.file?.lines != null }
        assertEquals("tail", model.state.value.file?.lines?.last())
        assertEquals(listOf("0", "524286", "1048572"), hub.asked.map { it.second.text("offset") })
    }

    @Test fun audioVideoAndSvgKeepTheirMimeAndExtension() = modelTest { scope ->
        val media = mapOf(
            "sound.wav" to (AssetKind.Audio to "audio/wav"),
            "clip.mp4" to (AssetKind.Video to "video/mp4"),
            "drawing.svg" to (AssetKind.Html to "image/svg+xml"),
        )
        val hub = FakeHub { _, params ->
            val (kind, mime) = media.getValue(params.text("path"))
            part(params, kind.name.lowercase(), mime = mime)
        }
        val model = model(scope, hub)
        for ((path, expected) in media) {
            val asset = model.opened(path)
            assertEquals(expected, asset.kind to asset.mime)
            assertEquals(path, File(asset.path).name)
            assertArrayEquals(data, File(asset.path).readBytes())
        }
    }

    @Test fun otherWaitsForFetchEvenOverTheRelay() = modelTest { scope ->
        val hub = FakeHub { _, params -> part(params, "other", mime = "application/octet-stream") }
        val client = HostClient(Pairing("http://fake", "token", relay = RelayPairing("a", "b", "c", "d")), hub)
        val model = model(scope, hub, client = client)
        model.openLink(FileLink("a.bin"))
        until { model.state.value.file?.waiting != null }
        assertEquals(6L, model.state.value.file?.waiting)
        assertEquals("131072", hub.asked.single().second.text("limit"))
        assertFalse(files.walk().any { it.isFile })
        model.fetch()
        model.fetch()
        until { model.state.value.file?.asset != null }
        assertEquals(AssetKind.Other, model.state.value.file?.asset?.kind)
        assertNull(model.state.value.file?.waiting)
        assertEquals(listOf("0", "3"), hub.asked.map { it.second.text("offset") })
    }

    @Test fun siblingsAreRelativeToTheAnsweredPageAndShareCopies() = modelTest { scope ->
        val hub = FakeHub { _, params ->
            when (params.text("path")) {
                "/work/site/home.html" -> part(params, "html", "site/home.html", mime = "text/html")
                "site/logo 1.png" -> part(params)
                "base.css" -> part(params, "text", mime = "text/css")
                "site/big" -> part(params, size = 20L * 1024 * 1024 + 1)
                else -> throw Refused("Missing")
            }
        }
        val model = model(scope, hub)
        assertNull(model.sibling("logo.png"))
        model.opened("/work/site/home.html")
        for (ref in listOf("", "#part", "?a", "https://x", "http:x", "file:x", "a+b:x", "//x", "/x",
            "a\\b", "a%5cb", "%2f%2fx", "%2fx", "file%3Ax", "a%00b", "a\u0000b", "~/x", "%zz")) {
            assertNull(ref, model.sibling(ref))
        }
        assertEquals(2, hub.asked.size)
        val copies = List(8) { scope.async(Dispatchers.Default) { model.sibling("./logo%201.png?v=2#here") } }.awaitAll()
        val image = copies.distinct().single()!!
        assertArrayEquals(data, File(image.path).readBytes())
        assertEquals(1, hub.asked.count { it.second.text("path") == "site/logo 1.png" && it.second.text("offset") == "3" })
        assertEquals("text/css", model.sibling("../base.css")?.mime)
        assertNull(model.sibling("missing"))
        assertNull(model.sibling("big"))
        assertEquals(1, hub.asked.count { it.second.text("path") == "site/big" })
        model.opened("site/logo 1.png")
        assertNull(model.sibling("logo.png"))
    }

    @Test fun cacheIsPrivateBoundedAndKeepsTheOpenPage() = modelTest { scope ->
        val hub = FakeHub { _, params ->
            val path = params.text("path")
            part(params, if (path.endsWith(".html")) "html" else "image",
                name = if (path == "a.png") "../\\..界界界界界界界界界界界界界界界界界界界界界界界界界界界界界界界界界界界界界界界界界界界界界界界界界界界界界界界界界界界界界界界界界界界界界界界界界界界界界界界界界界界界界界界界界界界界界界界界界界界界界界界界界界界界界界界界界界界界界界界界界界界界界界界界界界界界界界界界界界界界界界界界界界界界界界界界界界界界界界界界界界界界界界界界界界界界界界界界界界界界界界界界界界界界界界界界界界界界界界界界界界界界界界界界界界界界界界界界界界界界界界界界界界界界界界界界界界界界界界界界界界界界界界界界界界界界界界界界界界界界界界界界界界界界界界界界界界界界界界界界界界界界界界界界界界界界界界界界界界界界.png" else path)
        }
        val model = model(scope, hub, limit = 12)
        val second = model(scope, hub)
        val page = File(model.opened("page.html").path)
        val other = File(second.opened("page.html").path)
        assertNotEquals(page.parentFile.parentFile, other.parentFile.parentFile)
        val first = File(model.sibling("a.png")!!.path)
        assertTrue(first.isFile && first.name.endsWith(".png") && !first.name.startsWith('.'))
        assertTrue('\\' !in first.name && first.name.toByteArray().size <= 255)
        assertEquals(page.parentFile.parentFile, first.parentFile.parentFile)
        val next = File(model.sibling("b.png")!!.path)
        assertFalse(first.exists())
        assertTrue(page.isFile && next.isFile)
        model.close()
        until { !page.exists() }
        assertTrue(other.isFile)
    }

    @Test fun aSlowResourceDoesNotHoldUpTheRestOfThePage() = modelTest { scope ->
        val hub = FakeHub { _, params ->
            val path = params.text("path")
            if (path == "slow" && "stamp" in params) {
                awaitCancellation()
            }
            part(params, if (path == "home") "html" else "image")
        }
        val model = model(scope, hub)
        model.opened("home")
        val slow = scope.async { model.sibling("slow") }
        until { hub.asked.size == 4 }
        assertNotNull(withTimeout(2_000) { model.sibling("quick") })
        model.closeFile()
        assertNull(slow.await())
    }

    @Test fun aLateSiblingCannotEvictTheNewPage() = modelTest { scope ->
        val gate = CompletableDeferred<Unit>()
        val hub = FakeHub { _, params ->
            if (params.text("path") == "slow") {
                withContext(NonCancellable) { gate.await() }
            }
            part(params, "html")
        }
        val model = model(scope, hub, limit = 12)
        model.opened("first")
        val slow = scope.async { model.sibling("slow") }
        until { hub.asked.size == 3 }
        val second = try {
            File(model.opened("second").path)
        } finally {
            gate.complete(Unit)
        }
        assertNull(slow.await())
        assertTrue(second.isFile)
    }

    @Test fun failedEvictionDoesNotSpendTheSameSpaceTwice() = modelTest { scope ->
        val hub = FakeHub { _, params -> part(params) }
        val model = model(scope, hub, limit = 6)
        val copy = File(model.opened("old").path)
        // A non-empty directory can't be unlinked, even when the test runs as root.
        assertTrue(copy.delete() && copy.mkdir())
        val child = File(copy, "child")
        child.writeText("locked")
        model.openLink(FileLink("new"))
        until { model.state.value.file?.let { it.problem != null || it.asset != null } == true }
        assertNotNull(model.state.value.file?.problem)
        assertTrue(child.delete() && copy.delete())
        assertNotNull(model.opened("new"))
        assertFalse(copy.exists())
    }

    @Test fun changedOrMalformedPartsAreNeverPublished() = modelTest { scope ->
        val changed = "The file changed. Open it again."
        val hub = FakeHub { _, params ->
            when (params.text("path")) {
                "large" -> part(params, size = 100L * 1024 * 1024 + 1)
                "negative" -> part(params, size = -1)
                "stall" -> part(params, end = 0)
                "past" -> part(params, size = 1)
                "length" -> part(params, encoded = "YQ==")
                "base64" -> part(params, encoded = "####")
                "long" -> part(params, encoded = "a".repeat(700_000))
                "kind" -> part(params, "unknown")
                else -> if ("stamp" !in params) {
                    part(params)
                } else {
                    when (params.text("path")) {
                        "changed" -> throw Refused(changed)
                        "size" -> part(params, size = 7)
                        "version" -> part(params, stamp = "v2")
                        "name" -> part(params, name = "other")
                        "mime" -> part(params, mime = "text/plain")
                        else -> part(params, path = "other.png")
                    }
                }
            }
        }
        val model = model(scope, hub)
        for (path in listOf("changed", "large", "negative", "stall", "past", "length", "base64", "long",
            "kind", "size", "version", "name", "mime", "path")) {
            model.openLink(FileLink(path))
            until { model.state.value.file?.problem != null }
            if (path == "changed") {
                assertEquals(changed, model.state.value.file?.problem)
            }
            if (path == "large" || path == "changed") {
                assertEquals(askForFile(path), model.state.value.file?.request)
            }
            assertFalse(files.walk().any { it.isFile })
        }
    }

    @Test fun olderCopiesMakeRoomBeforeWritingTheNextFile() = modelTest { scope ->
        val gate = CompletableDeferred<Unit>()
        val hub = FakeHub { _, params ->
            if (params.text("path") == "third" && "stamp" in params) {
                gate.await()
            }
            part(params)
        }
        val model = model(scope, hub, limit = 12)
        val first = File(model.opened("first").path)
        val second = File(model.opened("second").path)
        model.opened("first")
        model.openLink(FileLink("third"))
        until { hub.asked.size == 7 }
        assertTrue(first.exists())
        assertFalse(second.exists())
        gate.complete(Unit)
        until { model.state.value.file?.asset != null }
    }

    @Test fun diskFailureIsAProblemAndDoesNotCancelTheModel()
    {
        val uncaught = mutableListOf<Throwable>()
        modelTest(uncaught) { scope ->
            files.writeText("no directory here")
            val hub = FakeHub { _, params -> part(params) }
            val model = sent(scope, hub)
            val full = model.opened(pdf)
            assertNotNull(full.problem)
            assertNull(full.request)
            model.openLink(FileLink("a.png"))
            until { model.state.value.file?.problem != null }
            assertNull(model.state.value.file?.request)
            assertTrue(files.delete())
            assertEquals(AssetKind.Image, model.opened("a.png").kind)
        }
        assertTrue(uncaught.isEmpty())
    }

    @Test fun leavingCancelsAndCleansPartialCopies() = modelTest { scope ->
        val hub = FakeHub { _, params ->
            if (params.text("path") == "slow" && "stamp" in params) {
                awaitCancellation()
            }
            part(params, if (params.text("path") == "page") "html" else "image")
        }
        val model = model(scope, hub)
        fun partial() = files.walk().any { it.extension == "tmp" }
        model.openLink(FileLink("slow"))
        until { partial() }
        model.closeFile()
        until { !partial() }
        assertNull(model.state.value.file)
        model.openLink(FileLink("slow"))
        until { partial() }
        model.opened("page")
        assertFalse(partial())
        val loading = scope.async { model.sibling("slow") }
        until { partial() }
        model.closeFile()
        assertNull(loading.await())
        until { !partial() }
        model.openLink(FileLink("slow"))
        until { partial() }
        model.close()
        until { files.listFiles().isNullOrEmpty() }
    }

    @Test fun aFolderSeenBeforeIsThereAtOnce() = modelTest { scope ->
        val hub = hub()
        val model = FilesModel(hub.host, scope, WorkFolder("p"))
        model.load()
        until { model.state.value.entries != null }
        model.open(src)
        until { model.state.value.entries != null }
        model.up()
        assertEquals(listOf(src, readme), model.state.value.entries)
        until { hub.calls("files.list").size == 3 }
    }

    @Test fun aFileIsSplitInLines() = modelTest { scope ->
        val model = FilesModel(hub().host, scope, WorkFolder("p"))
        model.open(readme)
        assertEquals(FileView("a.txt"), model.state.value.file)
        until { model.state.value.file?.lines != null }
        assertEquals(listOf("one", "two"), model.state.value.file?.lines)
        model.closeFile()
        assertNull(model.state.value.file)
    }

    @Test fun whatTheMachineRefusesIsSaidOnTheFileAndTheFolder() = modelTest { scope ->
        val model = FilesModel(hub().host, scope, WorkFolder("p"))
        model.open(HostFile("big", "big"))
        until { model.state.value.file?.problem != null }
        assertEquals("Too big", model.state.value.file?.problem)
        model.open(HostFile("gone", "gone", isDir = true))
        until { model.state.value.problem != null }
        assertEquals("No such folder", model.state.value.problem)
    }

    @Test fun aSlowAnswerForAFolderAlreadyLeftIsDropped() = modelTest { scope ->
        val gate = CompletableDeferred<Unit>()
        val hub = hub(gate, slow = "src")
        val model = FilesModel(hub.host, scope, WorkFolder("p"))
        model.load()
        until { model.state.value.entries != null }
        model.open(src)
        until { hub.calls("files.list").size == 2 }
        model.up()
        until { model.state.value.entries != null }
        gate.complete(Unit)
        delay(100)
        assertEquals("", model.state.value.folder)
        assertEquals(listOf(src, readme), model.state.value.entries)
    }
}
