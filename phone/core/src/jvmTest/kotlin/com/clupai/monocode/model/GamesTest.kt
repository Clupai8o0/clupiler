package com.clupai.monocode.model

import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test

class GamesTest
{
    @Test
    fun thePickerAndPageAgreeOnTheSevenIds()
    {
        assertEquals(listOf("blocks", "stack", "pacman", "poker", "sort", "solitaire", "chess"), GAMES.map { it.id })
        assertEquals(7, GAMES.distinctBy { it.id }.size)
    }

    @Test
    fun everyPictureIsASmallSquareOfKnownPixels()
    {
        for (game in GAMES) {
            val rows = game.picture
            assertTrue(game.id, rows.size in 1..12)
            assertTrue(game.id, rows.any { '#' in it })
            for (row in rows) {
                assertEquals(game.id, rows.size, row.length)
                assertTrue(game.id, row.all { it in ".#+-" })
            }
        }
    }
}
