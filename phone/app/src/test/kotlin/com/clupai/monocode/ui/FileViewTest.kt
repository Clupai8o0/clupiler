package com.clupai.monocode.ui

import androidx.compose.ui.platform.UriHandler
import androidx.compose.ui.text.LinkAnnotation
import androidx.compose.ui.text.font.FontFamily
import com.clupai.monocode.model.FileLink
import com.clupai.monocode.model.MdBlock
import com.clupai.monocode.model.parseInline
import com.clupai.monocode.model.parseMarkdown
import com.clupai.monocode.model.promptSpans
import java.net.URI
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class FileViewTest
{
    private val opened = mutableListOf<FileLink>()
    private val sites = mutableListOf<String>()
    private val browser = object : UriHandler
    {
        override fun openUri(uri: String)
        {
            sites.add(uri)
        }
    }
    private val message = "![Icon](art.png) [Here](lib/File.kt#L9) `report.pdf` `run()` [Site](https://example.com)"

    @Test
    fun chatLinksKeepLocalSitesOutOfTheBrowserEvenWithoutFileAccess()
    {
        val questions = mutableListOf<String>()
        val links = ChatLinks(browser) { questions.add(it) }
        val local = "http://localhost:5173"
        val web = "https://example.org/localhost"
        val text = buildSpanText(promptSpans("[Here]($local) [There]($web)"), links, null, false)
        for ((link) in text.getLinkAnnotations(0, text.length)) {
            link.linkInteractionListener!!.onClick(link)
        }
        links.openUri("http://127.0.0.1/")
        links.openUri("HTTPS://Example.org/A")
        assertEquals(listOf(local, "http://127.0.0.1/"), questions)
        assertEquals(listOf(web, "https://Example.org/A"), sites)
    }

    @Test
    fun localAddressesInAReplyKeepTheirPathAndLeaveSentencePunctuationOut()
    {
        val questions = mutableListOf<String>()
        val links = ChatLinks(browser) { questions.add(it) }
        val page = "http://localhost:5173"
        val other = "https://[::1]/a(b)"
        val spans = parseInline("It's running at $page. See ($other), or `$page`.")
        val text = buildSpanText(spans, links, null, false)
        val actions = text.getLinkAnnotations(0, text.length)
        assertEquals(listOf(page, other, page), actions.map { text.text.substring(it.start, it.end) })
        for ((link) in actions) {
            link.linkInteractionListener!!.onClick(link)
        }
        assertEquals(listOf(page, other, page), questions)
        assertTrue(sites.isEmpty())
    }

    @Test
    fun webAddressesOpenInTheBrowserWithOrWithoutCodeMarks()
    {
        val text = buildSpanText(promptSpans("See https://a.org/x, `https://b.org`"), browser, null, false)
        assertEquals("See https://a.org/x,  https://b.org ", text.text)
        for ((link) in text.getLinkAnnotations(0, text.length)) {
            link.linkInteractionListener!!.onClick(link)
        }
        assertEquals(listOf("https://a.org/x", "https://b.org"), sites)
    }

    @Test
    fun localLinksKeepSpacesInMarkdownAndPunctuationInCode()
    {
        val questions = mutableListOf<String>()
        val links = ChatLinks(browser) { questions.add(it) }
        val page = "http://localhost:5173/my page"
        val code = "http://localhost:5173/hello!"
        for (message in listOf("[Preview](<$page>)", "`$code`")) {
            val text = buildSpanText(promptSpans(message), links, null, false)
            val link = text.getLinkAnnotations(0, text.length).single().item
            link.linkInteractionListener!!.onClick(link)
        }
        assertEquals(listOf(page, code), questions)
        assertTrue(sites.isEmpty())
    }

    @Test
    fun aPageTypeHasNoCharsetAndAnSvgStaysAnSvg()
    {
        assertEquals("image/svg+xml", pageMime("IMAGE/SVG+XML; charset=utf-8", "drawing"))
        assertEquals("image/svg+xml", pageMime("application/octet-stream", "sample.SVG"))
        assertEquals("text/html", pageMime("text/html; charset=UTF-8", "sample.html"))
        val known = { name: String -> if (name == "docx") "application/word" else null }
        assertEquals("application/word", appMime("application/octet-stream", "/a.b/Plan.DOCX", known))
        assertEquals("application/word", appMime("", "plan.docx", known))
        assertEquals("application/octet-stream", appMime("", "/a.docx/plan", known))
        assertEquals("text/csv", appMime("text/csv; charset=utf-8", "plan.docx", known))
    }

    @Test
    fun linksInBothKindsOfMessageKeepTheirOwnActions()
    {
        val task = parseMarkdown("- [ ] $message").single() as MdBlock.Task
        for (spans in listOf(promptSpans(message), task.spans)) {
            opened.clear()
            sites.clear()
            val text = buildSpanText(spans, browser, { opened.add(it) }, false)
            val links = text.getLinkAnnotations(0, text.length)
            assertEquals(4, links.size)
            for ((action) in links) {
                action.linkInteractionListener!!.onClick(action)
            }
            assertEquals(listOf(FileLink("art.png"), FileLink("lib/File.kt", 9), FileLink("report.pdf")), opened)
            assertEquals(listOf("https://example.com"), sites)
            val code = text.spanStyles.single { text.text.substring(it.start, it.end).trim() == "report.pdf" }
            assertEquals(FontFamily.Monospace, code.item.fontFamily)
            assertEquals(Mono.Link, code.item.color)
        }
    }

    @Test
    fun aPathOnItsOwnOpensButOneInASentenceDoesNot()
    {
        opened.clear()
        val alone = buildSpanText(parseInline("Sources/Preview.swift:15"), browser, { opened.add(it) }, false)
        val (link) = alone.getLinkAnnotations(0, alone.length).single()
        link.linkInteractionListener!!.onClick(link)
        assertEquals("Sources/Preview.swift:15", alone.text)
        assertEquals(listOf(FileLink("Sources/Preview.swift", 15)), opened)
        for (text in listOf("See Sources/Preview.swift", "Done.")) {
            val other = buildSpanText(parseInline(text), browser, { opened.add(it) }, false)
            assertEquals(0, other.getLinkAnnotations(0, other.length).size)
        }
    }

    @Test
    fun promptsWithNoLinksStayLiteral()
    {
        val prompt = "Try **this** and `run()`"
        assertEquals(prompt, buildSpanText(promptSpans(prompt), browser, null, false).text)
    }

    @Test
    fun pdfPagesFitAPhoneAndStayBoundedOnTablets()
    {
        assertEquals(1080 to 1620, pdfSize(400, 600, 1080))
        val (width, height) = pdfSize(595, 842, 2560)
        assertTrue(width * height <= 8_000_000)
        assertEquals(595.0 / 842, width.toDouble() / height, 0.001)
        assertEquals(1 to 8192, pdfSize(1, Int.MAX_VALUE, 1080))
        assertEquals(1.5f, pageZoomRatio(2f, 3f, 1500f))
        assertEquals(1f, pageZoomRatio(2f, 3f, 21600f))
        assertEquals(0.675f, pageZoomRatio(3f, 1f, 21600f))
    }

    @Test
    fun withoutAccessOnlyTheWebLinkIsInteractive()
    {
        val text = buildSpanText(parseInline(message), browser, null, true)
        assertTrue(text.text.startsWith("Icon Here "))
        assertTrue(text.text.endsWith("Site ▍"))
        val link = text.getLinkAnnotations(0, text.length).single().item as LinkAnnotation.Url
        assertEquals("https://example.com", link.url)
        val code = text.spanStyles.filter { it.item.fontFamily == FontFamily.Monospace }
        assertEquals(listOf(Mono.Text, Mono.Text), code.map { it.item.color })
    }

    @Test
    fun localResourcesRemainRelativeAndKeepTheirUrlEncoding()
    {
        val page = PageAddress("notes/pages/the report.html")
        val url = URI(page.url)
        assertEquals(page.url + "#totals", url.resolve("the%20report.html#totals").toString())
        assertEquals("https", url.scheme)
        assertTrue(url.host.endsWith(".invalid"))
        assertEquals("img/a%20b%23.png", page.resource(url.resolve("./img/a%20b%23.png?q=1#here").toString()))
        assertEquals("../font.woff", page.resource(url.resolve("../font.woff").toString()))
        assertEquals("../_/icon.png", page.resource(url.resolve("../_/icon.png").toString()))
        assertNull(page.resource(url.resolve("/root.css").toString()))
        assertNull(page.resource(url.resolve("../../../private.txt").toString()))
    }

    @Test
    fun eachPageHasAnIsolatedOriginAndOnlyLocalConnections()
    {
        val page = PageAddress("page.svg")
        val other = PageAddress("page.svg")
        assertNotEquals(page.origin, other.origin)
        for (address in listOf(other.url, "https://example.org/x", "content://app/id", "file:///x",
            page.url.replace(".invalid", ".invalid.example.org"), page.url.replace("https:", "http:"))) {
            assertNull(page.resource(address))
        }
        val policy = page.headers.getValue("Content-Security-Policy").split("; ")
        assertTrue("connect-src ${page.origin} data: blob:" in policy)
        assertTrue("default-src ${page.origin} data: blob:" in policy)
        assertTrue("worker-src 'none'" in policy)
        assertTrue("webrtc 'block'" in policy)
        assertFalse(policy.any { "unsafe-eval" in it })
    }

    @Test
    fun theOfflineGuardRunsBeforePageScriptsAndPreservesTheSvgRoot()
    {
        val script = "<script>run()</script>"
        val root = """<?xml version="1.0"?><!-- Exported drawing --><svg xmlns="http://www.w3.org/2000/svg">"""
        val body = "$script<text>café</text></svg>"
        val svg = offlinePage((root + body).byteInputStream(), true)!!.bufferedReader().use { it.readText() }
        assertTrue(svg.startsWith(root))
        assertTrue(svg.endsWith(body))
        val html = offlinePage(script.byteInputStream(), false)!!.bufferedReader().use { it.readText() }
        for (document in listOf(html, svg)) {
            assertTrue("RTCPeerConnection" in document.substringBefore(script))
            assertTrue("WebSocket" in document.substringBefore(script))
        }
        val unknown = "<svg/>".byteInputStream()
        assertNull(offlinePage(unknown, true))
        assertEquals("<svg/>", unknown.bufferedReader().use { it.readText() })
    }

    @Test
    fun sizeOfAnUnknownFile()
    {
        assertEquals("0 bytes", fileSize(0))
        assertEquals("1 byte", fileSize(1))
        assertEquals("1.5 KB", fileSize(1536))
        assertEquals("12 MB", fileSize(12L * 1024 * 1024))
    }
}
