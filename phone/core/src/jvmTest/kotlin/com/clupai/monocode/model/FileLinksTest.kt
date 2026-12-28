package com.clupai.monocode.model

import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Test

class FileLinksTest
{
    @Test fun locationsComeOffBeforeDecoding()
    {
        for (ending in listOf(":12", ":12:3", ":12#heading", "#L12", "#L12-L20")) {
            assertEquals(FileLink("main.ts", 12), fileLink(" main.ts$ending "))
        }
        assertEquals(FileLink("./docs/My Guide.md", 7), fileLink("./docs/My%20Guide.md#L7-L9"))
        assertEquals(FileLink("report#L2.md"), fileLink("report%23L2.md#heading:3"))
        assertEquals(FileLink("#chart.png"), fileLink("%23chart.png"))
        assertEquals(FileLink("?chart.png"), fileLink("%3Fchart.png"))
        assertEquals(FileLink("docs/chart.png"), fileLink("docs/chart.png?raw=1"))
        assertEquals(FileLink("x?y.txt", 2), fileLink("x%3Fy.txt?plain=1#L2"))
        assertEquals(FileLink("a+é%20.txt"), fileLink("a+%C3%A9%2520.txt"))
        assertEquals(FileLink("progress%done.md"), fileLink("progress%done.md"))
        assertEquals(FileLink(".gitignore"), fileLink(".gitignore:0"))
        assertEquals(FileLink("Dockerfile", 4), fileLink("Dockerfile:4"))
        assertEquals(FileLink("~/notes.md"), fileLink("~/notes.md"))
        assertEquals(FileLink("/tmp/a b", 2), fileLink("file://localhost/tmp/a%20b:2"))
        assertEquals(FileLink("C:/a b.kt", 2), fileLink("file:///C:/a%20b.kt#L2"))
        assertEquals(FileLink("C:/a.kt", 4), fileLink("C:\\a.kt:4"))
    }

    @Test fun webLinksAndNetworkSharesAreNeverFiles()
    {
        for (value in listOf(
            "", " ", ".", "word", "#here", "#L12", "?q=a.png", "https://example.com/a.ts", "http://host/foo",
            "mailto:me@work.co", "data:text/html,file.md", "javascript:main.ts:12", "javascript%3A../main.ts",
            "custom+test://a/b", "//host/a.png", "\\\\host\\a.png", "/%2fhost/a.png", "/%5Chost/a.png",
            "%5c%5Chost/share/a.png", "file://host/a.png", "file:////host/a.png", "file://localhost/%5Chost/a.png",
            "a%00.txt",
        )) {
            assertNull(value, fileLink(value))
            assertNull(value, fileInCode(value))
        }
    }

    @Test fun codeMustLookLikeOneFile()
    {
        for (path in listOf("README.md", "App.swift", "Photo.PNG", "build.gradle.kts", "/etc/hosts", "~/tool",
            "src/file.custom", "../x.pdf", "index.html", "a.svg", "song.mp3", "movie.mov")) {
            assertEquals(path, FileLink(path), fileInCode(path))
        }
        assertEquals(FileLink("clip.3gp"), fileLink("clip.3gp"))
        assertEquals(FileLink("src/main.kt", 23), fileInCode("src/main.kt:23:2"))
        for (value in listOf(
            "a.b()", "foo/bar", "foo/.cache/", "1.2.3", "example.com", "example.org", "site.xyz", "file.unknown",
            "a b.png", " x.txt", "a/b\nfile.ts", "*.md", "src/?.js", "/a?.js", "foo/[ab].ts", "--out=a/b.md", "-v.txt",
            "foo({x}).ts", "a=b.js", "https://site.org/foo.kt",
        )) {
            assertNull(value, fileInCode(value))
        }
    }

    @Test fun resourcesKeepThePagesRoot()
    {
        assertEquals("/img/p.png", siblingPath("/site/index.html", "../../img/p.png"))
        assertEquals("C:/img/p.png", siblingPath("C:/site/index.html", "../../img/p.png"))
        assertEquals("C:/site/p.png", siblingPath("C:\\site\\index.html", "p.png"))
        assertNull(siblingPath("site/page.html", "C:/img/p.png"))
        assertNull(siblingPath("site/page.html", "../~"))
    }
}
