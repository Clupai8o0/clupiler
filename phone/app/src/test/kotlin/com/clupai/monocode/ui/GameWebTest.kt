package com.clupai.monocode.ui

import com.clupai.monocode.model.GAMES
import com.clupai.monocode.model.GAME_HEADERS
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class GameWebTest
{
    private val page = "https://games.invalid/games.html"

    @Test
    fun onlyTheChosenDocumentCanBeRead()
    {
        for (game in GAMES) {
            val address = GameAddress(game, 24)
            assertEquals("$page#${game.id}&bottom=24", address.url)
            assertTrue(address.serves(page, "GET", true, false))
            assertTrue(address.serves(address.url, "GET", true, false))
            assertFalse(address.serves(page, "POST", true, false))
            assertFalse(address.serves(page, "GET", false, false))
            assertFalse(address.serves(page, "GET", true, true))
            for (other in listOf(
                "$page?", "$page#other", "$page/more", "https://games.invalid/",
                "https://games.invalid@elsewhere.invalid/games.html", "http://games.invalid/games.html",
                "https://games.invalid:1234/games.html", "file:///android_asset/games.html", "content://games.html",
            )) {
                assertFalse(other, address.serves(other, "GET", true, false))
            }
        }
    }

    @Test
    fun onlyLocalSubresourcesCanBypassTheAssetLoader()
    {
        val address = GameAddress(GAMES.first(), 0)
        for (scheme in listOf("data", "blob")) {
            assertTrue(address.embedded(scheme, "GET", false, false))
            assertFalse(address.embedded(scheme, "GET", true, false))
            assertFalse(address.embedded(scheme, "POST", false, false))
            assertFalse(address.embedded(scheme, "GET", false, true))
        }
        for (other in listOf("https", "http", "content", "file", "javascript", null)) {
            assertFalse(address.embedded(other, "GET", false, false))
        }
    }

    @Test
    fun onlyInlineCodeAndLocalWorkersAreAllowed()
    {
        val policy = GAME_HEADERS.getValue("Content-Security-Policy").split("; ")
        assertTrue("default-src 'none'" in policy)
        assertTrue("connect-src 'none'" in policy)
        assertTrue("script-src 'unsafe-inline'" in policy)
        assertTrue("worker-src blob: data:" in policy)
        assertFalse(policy.any { it.startsWith("sandbox") })
    }
}
