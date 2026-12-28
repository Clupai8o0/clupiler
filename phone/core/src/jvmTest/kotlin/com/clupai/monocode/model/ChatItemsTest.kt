package com.clupai.monocode.model

import com.clupai.monocode.core.Block
import com.clupai.monocode.core.HostJson
import com.clupai.monocode.core.RemoteAttachment
import com.clupai.monocode.core.SentPicture
import kotlinx.serialization.encodeToString
import org.junit.Assert.*
import org.junit.Test

class ChatItemsTest
{
    private val photo = RemoteAttachment("a", "one.png", "image/png", "image", 42)
    private fun reply(text: String) = Block("b", "assistant", text)

    @Test fun picturesUseTheBlockIdAndNeverKeepTheComputersPath()
    {
        val block = HostJson.decodeFromString<Block>("""{"id":"sent","role":"image",
            "image":{"path":"/private/x","name":"x.png","mimeType":"image/png","size":42,"alt":"View"}}""")
        assertEquals(SentPicture("x.png", "image/png", 42, "View"), block.image)
        assertFalse(HostJson.encodeToString(block).contains("/private"))
        assertEquals(listOf(photo, photo.copy(id = "sent", name = "x.png")), block.copy(attachments = listOf(photo)).files)
        val unnamed = block.copy(image = SentPicture())
        assertEquals("Picture", unnamed.files.single().name)
        assertEquals("Picture", chatItems(listOf(unnamed), false).pictures.single().name)
        assertTrue(reply("").files.isEmpty())
    }

    @Test fun onlyFinishedVisibleMessagesCountAndOnlyPeopleAndTheAssistantSupplyLinks()
    {
        val message = reply("[copy](x.pdf) https://example.org").copy(attachments = listOf(photo))
        assertTrue(chatItems(listOf(message.copy(internal = true), message.copy(draft = true),
            message.copy(streaming = true)), true).isEmpty)
        val roles = listOf("user", "tool", "system", "reasoning", "image")
        val blocks = roles.map { message.copy(role = it, attachments = listOf(photo.copy(id = it))) }
        val items = chatItems(blocks, true)
        assertEquals(roles.reversed(), items.pictures.map { it.attachment?.id })
        assertFalse(items.isEmpty)
        assertEquals(listOf("example.org"), items.links.map { it.name })
        assertTrue(items.files.isEmpty() && items.previews.isEmpty())
    }

    @Test fun aPersonsLinksCountAsTyped()
    {
        val typed = reply("Like https://a.org/x_y and [this one](https://b.org), not [notes](notes.md) or `src/Main.kt`")
        val items = chatItems(listOf(typed.copy(role = "user")), true)
        assertEquals(listOf("https://a.org/x_y", "https://b.org"), items.links.map { it.url })
        assertTrue(items.files.isEmpty())
    }

    @Test fun spacesInAnAddressAreEncoded()
    {
        val items = chatItems(listOf(reply("[Report](<https://a.org/my report.html>)")), true)
        assertEquals("https://a.org/my%20report.html", items.links.single().url)
        assertTrue(localSite("http://localhost:3000/my page"))
    }

    @Test fun aNameBeatsABareAddress()
    {
        val named = reply("[The docs](https://a.org/guide)")
        val bare = reply("See https://a.org/guide")
        for (blocks in listOf(listOf(named, bare), listOf(bare, named))) {
            assertEquals(listOf("The docs"), chatItems(blocks, true).links.map { it.name })
        }
    }

    @Test fun aSlashAtTheEndCountsOnlyInsideAQuery()
    {
        val urls = listOf("https://a.org/x/", "https://a.org/x", "https://a.org/?p=/a/", "https://a.org/?p=/a",
            "https://a.org/#/", "https://a.org/#")
        assertEquals(listOf(urls[0]) + urls.drop(2), chatItems(listOf(reply(urls.joinToString("\n"))), true).links.map { it.url })
    }

    @Test(timeout = 5000) fun manyAddressesStayQuick()
    {
        val text = (1..40_000).joinToString("\n") { "https://a.org/$it" }
        val links = chatItems(listOf(reply("[One](https://a.org/1)"), reply(text)), true).links
        assertEquals(40_000, links.size)
        assertEquals("One", links.first().name)
    }

    @Test fun newestWinsPerSourceAndOrderWithinEachReplyIsStable()
    {
        val old = reply("[old](https://a.org/) https://b.org [src](src/Main.kt#L1) [note](note.md)")
            .copy(attachments = listOf(photo))
        val next = reply("[Docs](https://a.org) [src](src/Main.kt:12) [again](src/Main.kt:13) https://c.org")
            .copy(attachments = listOf(photo.copy(name = "two.png"), photo.copy(id = "src/Main.kt")))
        val items = chatItems(listOf(old, next), true)
        assertEquals(listOf("two.png", "one.png"), items.pictures.map { it.name })
        assertEquals(listOf("Docs", "c.org", "b.org"), items.links.map { it.name })
        assertEquals(listOf("a.org", "", ""), items.links.map { it.detail })
        assertEquals(listOf(FileLink("src/Main.kt", 12), FileLink("note.md")), items.files.map { it.file })
        assertEquals(listOf("Main.kt", "note.md"), items.files.map { it.name })
        assertEquals(listOf("src", ""), items.files.map { it.detail })
        val all = items.pictures + items.links + items.files
        assertEquals(all.size, all.distinctBy { it.id }.size)
        assertTrue(all.all { listOfNotNull(it.file, it.attachment, it.url).size == 1 })
        assertEquals(items, chatItems(listOf(old, next), true))
        assertEquals(items.links.first().id, chatItems(listOf(old), true).links.first().id)
    }

    @Test fun allMarkdownSpansExceptFences()
    {
        val message = reply("""
            # [heading](https://a.org)
            See (https://b.org/a_(b)), **https://c.org!** and *https://d.org*.
            - https://e.org/path].
            1. `http://localhost:80`
            - [x] [task](https://g.org)
            > https://h.org

            | [header](https://i.org) | https://j.org |
            | --- | --- |
            | https://k.org | https://[::1]:8080/x} |

            ~~~
            [bad](x.png) https://hidden.org
            ~~~
            [mail](mailto:a@b.com) [other](ftp://a.org) `curl http://no.org` `Main.kt` `src/a.txt`
        """.trimIndent())
        val items = chatItems(listOf(message), true)
        assertEquals(listOf("https://a.org", "https://b.org/a_(b)", "https://c.org", "https://d.org",
            "https://e.org/path", "http://localhost:80", "https://g.org", "https://h.org", "https://i.org",
            "https://j.org", "https://k.org", "https://[::1]:8080/x"), items.links.map { it.url })
        assertEquals(listOf("localhost:80", "[::1]:8080/x"), items.links.filter { it.kind == ItemKind.Local }.map { it.name })
        assertTrue(items.files.isEmpty() && items.previews.isEmpty())
    }

    @Test fun previewPathsIncludeAllMediaFromTheComputer()
    {
        val extensions = mapOf(
            ItemKind.Page to "html htm svg",
            ItemKind.Pdf to "pdf",
            ItemKind.Picture to "png jpg jpeg gif webp bmp ico tif tiff heic heif avif",
            ItemKind.Video to "mp4 m4v mov webm mkv avi ogv mpg mpeg 3gp 3g2",
            ItemKind.Audio to "mp3 wav m4a aac flac ogg oga opus aif aiff",
        )
        for ((kind, group) in extensions) {
            val names = group.split(" ").map { "sample.${it.uppercase()}" }
            val text = names.joinToString(" ") { "`$it`" }
            val items = chatItems(listOf(reply(text)), true)
            assertEquals(names, items.previews.map { it.file?.path })
            assertTrue(items.previews.all { it.kind == kind })
            assertFalse(items.isEmpty)
        }
    }

    @Test fun emphasisPreservesLinksAndInlineCode()
    {
        val items = chatItems(listOf(reply("**[Download](report.pdf)** *`preview.html`* " +
            "**[Docs](https://example.org/docs/)** https://example.org/docs")), true)
        assertEquals(listOf("report.pdf", "preview.html"), items.previews.map { it.name })
        assertEquals("Docs", items.links.single().name)
        assertEquals("https://example.org/docs/", items.links.single().url)
    }

    @Test fun linksSurviveNestedEmphasisAndUnderscoresInAddresses()
    {
        val items = chatItems(listOf(reply("**See *[report](report.pdf)* here** " +
            "https://example.org/_draft_/page https://example.org/_draft_/page//")), true)
        assertEquals("report.pdf", items.previews.single().name)
        assertEquals("https://example.org/_draft_/page", items.links.single().url)
    }

    @Test fun anAddressIsNamedWithoutItsSchemeAndCodeCountsOnlyWhenItIsOneAddress()
    {
        val items = chatItems(listOf(reply("[https://a.org/x](https://a.org/x) **Go to https://b.org/y now** " +
            "_https://c.org_ `https://d.org` `open https://e.org` `https://f.org/x --verbose`"),
            Block(id = "typed", role = "user", text = "`https://g.org/x --verbose`")), false)
        assertEquals(listOf("a.org/x", "b.org/y", "c.org", "d.org"), items.links.map { it.name })
        assertTrue(isSite("http://localhost:3000/a?b") && !isSite("open https://e.org") && !isSite("e.org"))
    }

    @Test fun onlyPicturesShowInTheChatAndFoldersNeverOpen()
    {
        assertEquals(MessageFileKind.Picture, photo.messageKind)
        assertEquals(MessageFileKind.Picture, photo.copy(name = "Picture").messageKind)
        for (file in listOf(photo.copy(name = "page.SVG"), photo.copy(name = "x", mimeType = "image/svg+xml; charset=utf-8"),
            photo.copy(kind = "file"), photo.copy(name = "a.txt", kind = "file", mimeType = "text/plain"))) {
            assertEquals(MessageFileKind.File, file.messageKind)
        }
        assertEquals(MessageFileKind.Folder, photo.copy(kind = "file", mimeType = "inode/directory").messageKind)
    }

    @Test fun typesUseExtensionThenMimeAndLimitedAccessKeepsWhatWasSentAndWebLinks()
    {
        val files = listOf(
            photo, photo.copy(id = "b", name = "x.SVG"), photo.copy(id = "c", name = "x", mimeType = "image/svg+xml"),
            RemoteAttachment("d", "d.pdf", "video/mp4", "file", 2),
            RemoteAttachment("e", "e", "audio/mpeg", "file", 2),
            RemoteAttachment("f", "f", "video/mp4", "file", 2),
            RemoteAttachment("g", "g", "application/pdf", "file", 2),
            RemoteAttachment("h", "h", "text/html; charset=utf-8", "file", 2),
            RemoteAttachment("i", "data.zip", "application/zip", "file", 2),
            RemoteAttachment("j", "folder.jpg", "inode/directory", "file", 0),
        )
        val block = reply("![plot](dir/p.png) [text](x.txt) https://a.org").copy(attachments = files)
        val all = chatItems(listOf(block), true)
        assertEquals(photo, all.pictures.single().attachment)
        assertEquals(listOf(ItemKind.Page, ItemKind.Page, ItemKind.Pdf, ItemKind.Audio, ItemKind.Video,
            ItemKind.Pdf, ItemKind.Page, ItemKind.Picture), all.previews.map { it.kind })
        assertEquals(FileLink("dir/p.png"), all.previews.last().file)
        assertEquals(listOf("data.zip", "x.txt"), all.files.map { it.name })
        val limited = chatItems(listOf(block), false)
        assertEquals(all.pictures, limited.pictures)
        assertEquals(all.previews.dropLast(1), limited.previews)
        assertEquals("data.zip", limited.files.single().name)
        assertEquals(ItemKind.Web, limited.links.single().kind)
    }

    @Test fun localAddressesMatchOnlyTheHostOfAWebAddress()
    {
        for (host in listOf("localhost", "a.b.LOCALHOST", "127.0.0.1", "127.255.1.0", "0.0.0.0", "[::1]")) {
            assertTrue(host, localSite("HTTP://$host:5173/site"))
            assertTrue(host, localSite("https://$host?q=x"))
        }
        for (url in listOf("localhost", "//localhost", "ftp://localhost", "http://localhost.org",
            "http://localhost@example.com", "http://xlocalhost", "https://web.org/localhost", "http://127.1",
            "http://127.256.0.0", "http://127.0.0.1.org", "http://[::10]", "http://192.168.0.1")) {
            assertFalse(url, localSite(url))
        }
    }

    @Test fun requestsUseThePersonsWords()
    {
        assertEquals("I'm on my phone. Show me what you made so I can open it here: a screenshot, a file or a single-file page. Save it in this project's folder and link it in your reply.", SHOW_ME)
        assertEquals("I'm on my phone, so I can't open http://localhost. Show me that page here: send a screenshot, or save a single-file copy in this project's folder and link it in your reply.", askForSite("http://localhost"))
        assertEquals("I'm on my phone and can't open `a b.pdf`. Send me a version I can open here, like a picture, a PDF or a single-file page. Save it in this project's folder and link it in your reply.", askForFile("a b.pdf"))
    }
}
