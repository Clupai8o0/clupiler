package com.clupai.monocode.ui

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotEquals
import org.junit.Assert.assertTrue
import org.junit.Test

class LiveSiteTest
{
    private val isHere = { url: String -> url.startsWith("http://localhost:5173") }

    @Test
    fun addressAndTitleFormattingForTheBar()
    {
        assertEquals("localhost:5173", liveAddressLabel("http://localhost:5173"))
        assertEquals("localhost:5173", liveAddressLabel("http://localhost:5173/"))
        assertEquals("localhost:5173/garden", liveAddressLabel("http://localhost:5173/garden"))
        assertEquals("localhost:5173/garden?v=2", liveAddressLabel("http://localhost:5173/garden?v=2"))

        assertEquals("The garden" to "localhost:5173", liveBarTitle("The garden", "localhost:5173"))
        assertEquals("localhost:5173" to null, liveBarTitle("", "localhost:5173"))
        assertEquals("localhost:5173" to "localhost:5173/a", liveBarTitle("", "localhost:5173/a"))
        assertEquals("localhost:5173" to null, liveBarTitle("http://localhost:5173/", "localhost:5173"))
        assertEquals("localhost:5173" to null, liveBarTitle("about:blank", "localhost:5173"))
    }

    @Test
    fun userAgentAndProfileNameAreStableAndIsolated()
    {
        assertEquals("Mozilla/5.0 Clupiler/secret", liveUserAgent("Mozilla/5.0", "secret"))
        assertEquals("Clupiler/secret", liveUserAgent("", "secret"))

        val mac = liveProfileName("mac")
        val vivo = liveProfileName("vivo")
        assertEquals(mac, liveProfileName("mac"))
        assertNotEquals(mac, vivo)
        assertTrue(mac.startsWith("live-"))
        assertNotEquals("Default", liveProfileName("Default"))
    }

    @Test
    fun cleartextRequestsStayOnTheTunnelOnly()
    {
        val direct = liveProxy(setOf(5173, 8080)).bypassRules
        assertTrue("localhost:5173" in direct)
        assertTrue("[::1]:8080" in direct)
        assertTrue("<-loopback>" in direct)
        assertFalse("localhost:9999" in direct)
        assertFalse("http://*" in direct)
        assertFalse("ws://*" in direct)

        assertTrue(allowsLiveRequest("http://localhost:5173/app.js", isHere))
        assertTrue(allowsLiveRequest("https://cdn.example.com/app.js", isHere))
        assertTrue(allowsLiveRequest("data:image/png;base64,abc", isHere))
        assertTrue(allowsLiveRequest("blob:http://localhost:5173/123", isHere))
        assertTrue(allowsLiveRequest("about:blank", isHere))

        assertFalse(allowsLiveRequest("http://example.com/app.js", isHere))
        assertFalse(allowsLiveRequest("http://localhost:9999/other", isHere))
        assertFalse(allowsLiveRequest("http://127.0.0.1:9999/other", isHere))
        assertFalse(allowsLiveRequest("file:///etc/hosts", isHere))
        assertFalse(allowsLiveRequest("content://com.clupai.monocode.capture/x", isHere))
    }

    @Test
    fun externalLinksOpenOutsideOnlyFromTheMainFrame()
    {
        assertEquals(LiveNavigation.Load, liveNavigationAction("http://localhost:5173/next", true, isHere))
        assertEquals(LiveNavigation.NotRunning, liveNavigationAction("http://localhost:4000/", true, isHere))
        assertEquals(LiveNavigation.NotRunning, liveNavigationAction("https://127.0.0.1:8443/", true, isHere))
        assertEquals(LiveNavigation.Block, liveNavigationAction("about:blank", true, isHere))
        assertEquals(LiveNavigation.OpenOutside, liveNavigationAction("https://example.com/docs", true, isHere))
        assertEquals(LiveNavigation.OpenOutside, liveNavigationAction("http://example.com/docs", true, isHere))
        assertEquals(LiveNavigation.OpenOutside, liveNavigationAction("mailto:hi@example.com", true, isHere))
        assertEquals(LiveNavigation.OpenOutside, liveNavigationAction("tel:+15551234567", true, isHere))
        assertEquals(LiveNavigation.Block, liveNavigationAction("file:///etc/hosts", true, isHere))
        assertEquals(LiveNavigation.Block, liveNavigationAction("intent://scan/#Intent;end", true, isHere))
        assertEquals(LiveNavigation.Block, liveNavigationAction("monocode://pair?url=https://evil", true, isHere))
        assertEquals(LiveNavigation.Block, liveNavigationAction("https://", true, isHere))

        assertEquals(LiveNavigation.Load, liveNavigationAction("https://example.com/embed", false, isHere))
        assertEquals(LiveNavigation.Load, liveNavigationAction("http://localhost:5173/frame", false, isHere))
        assertEquals(LiveNavigation.Block, liveNavigationAction("http://example.com/embed", false, isHere))
        assertEquals(LiveNavigation.Block, liveNavigationAction("mailto:hi@example.com", false, isHere))
        assertEquals(LiveNavigation.Block, liveNavigationAction("file:///etc/hosts", false, isHere))
    }
}
