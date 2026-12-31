package com.clupai.monocode.ui

import com.clupai.monocode.core.Link
import com.clupai.monocode.model.FakePhoneModel
import com.clupai.monocode.model.GAMES
import com.clupai.monocode.model.Screen
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertSame
import org.junit.Assert.assertTrue
import org.junit.Test

class PageAndLayoutTest
{
    private val flags = listOf(false to false, false to true, true to false, true to true)

    @Test
    fun pairIsAlwaysPair()
    {
        for ((machines, courses) in flags) {
            assertSame(Page.Pair, pageFor(Screen.Pair, machines, courses))
        }
    }

    @Test
    fun chatsAndProjectsShowHomeUnlessMachinesIsOpen()
    {
        for (screen in listOf(Screen.Chats, Screen.Projects)) {
            assertSame(Page.Home, pageFor(screen, machinesOpen = false, coursesOpen = true))
            assertSame(Page.Machines, pageFor(screen, machinesOpen = true, coursesOpen = false))
        }
    }

    @Test
    fun recallShowsCoursesOnlyWhenOpen()
    {
        assertSame(Page.Recall, pageFor(Screen.Recall, machinesOpen = true, coursesOpen = false))
        assertSame(Page.Courses, pageFor(Screen.Recall, machinesOpen = false, coursesOpen = true))
    }

    @Test
    fun gamesOpenOfflineAndBackReturnsThroughPlayToMore()
    {
        for (home in listOf(Screen.Chats, Screen.Projects)) {
            val ui = PhoneUi(FakePhoneModel(home, Link.Offline("Away")))
            ui.select(HomeTab.More)
            ui.openGame(GAMES.first())
            assertSame(Page.Home, ui.page)
            ui.openPlay()
            ui.openPlay()
            ui.openMachines()
            assertSame(Page.Play, ui.page)
            assertEquals(1, ui.page.depth)
            assertTrue(ui.canGoBack)
            for (game in GAMES) {
                ui.openGame(game)
                ui.openGame(GAMES.last())
                ui.openPlay()
                assertEquals(Page.Playing(game), ui.page)
                assertEquals(2, ui.page.depth)
                assertEquals("game/${game.id}", ui.page.key)
                assertTrue(ui.canGoBack)
                assertEquals(ui.play, playFrom(ui.play.saved()))
                ui.back()
                assertSame(Page.Play, ui.page)
            }
            assertEquals(OpenPlay(), playFrom(ui.play.saved()))
            ui.back()
            assertSame(Page.Home, ui.page)
            assertEquals(HomeTab.More, ui.tab)
            assertNull(playFrom(ui.play.saved()))
            ui.back()
            assertEquals(HomeTab.Chats, ui.tab)
        }
    }

    @Test
    fun playCannotCoverPairOrAnAlert()
    {
        val play = OpenPlay(GAMES.last())
        assertSame(Page.Pair, pageFor(Screen.Pair, false, false, play = play))
        val ui = PhoneUi(FakePhoneModel(Screen.Chats), tab = HomeTab.More, play = play)
        assertEquals(Page.Playing(GAMES.last()), ui.page)
        ui.prepareForAlert()
        assertNull(ui.play)
        assertSame(Page.Home, ui.page)
        assertEquals(HomeTab.Chats, ui.tab)
        ui.select(HomeTab.More)
        ui.openPlay()
        ui.shown(Screen.Chat("abc", "s9", "Title"))
        assertNull(ui.play)
    }

    @Test
    fun projectAndChatKeepTheirSubject()
    {
        val project = project(id = "abc")
        val chat = Screen.Chat("abc", "s9", "Title")
        assertEquals(Page.Project(project), pageFor(Screen.Sessions(project), true, true))
        assertEquals(Page.Chat(chat), pageFor(chat, true, true))
    }

    @Test
    fun pagesHaveDepthAndDistinctKeys()
    {
        val pages = listOf(
            Page.Pair,
            Page.Home,
            Page.Machines,
            Page.Recall,
            Page.Courses,
            Page.Project(project(id = "abc")),
            Page.Chat(Screen.Chat("abc", "s9", "Title")),
        )
        assertEquals(listOf(0, 0, 1, 1, 2, 1, 2), pages.map { it.depth })
        assertEquals(
            listOf("pair", "home", "machines", "recall", "courses", "project/abc", "chat/s9"),
            pages.map { it.key },
        )
    }

    @Test
    fun setupWordAcceptsSmallTalkBackStepsAndDirectSelections()
    {
        assertEquals(1, setupAdjustment(0, .05f, 2))
        assertEquals(-1, setupAdjustment(1, .95f, 2))
        assertEquals(0, setupAdjustment(1, 1.05f, 2))
        assertEquals(2, setupAdjustment(0, 2f, 3))
    }

    @Test
    fun noChoicesNeedNoWidths()
    {
        assertEquals(emptyList<Int>(), choiceWidths(emptyList(), 0, 8))
    }

    @Test
    fun choicesShareEquallyWhenTheyFit()
    {
        assertEquals(listOf(100), choiceWidths(listOf(10), 100, 8))
        assertEquals(listOf(46, 46), choiceWidths(listOf(10, 46), 100, 8))
        assertEquals(listOf(0), choiceWidths(listOf(0), 0, 8))
    }

    @Test
    fun aWideChoiceKeepsItsWidthAndSharesTheSpare()
    {
        assertEquals(listOf(30, 70), choiceWidths(listOf(20, 60), 108, 8))
        assertEquals(listOf(20, 80), choiceWidths(listOf(20, 80), 108, 8))
    }

    @Test
    fun choicesThatDoNotFitGiveNull()
    {
        assertNull(choiceWidths(listOf(20, 81), 108, 8))
        assertNull(choiceWidths(listOf(101), 100, 0))
        assertNull(choiceWidths(listOf(1, 1, 1), 10, 8))
    }

    @Test
    fun theNewChatMessageTakesWhatThePickersLeave()
    {
        assertEquals(1700, messageHeight(room = 1900, picks = 200, line = 140))
        assertEquals(140, messageHeight(room = 340, picks = 200, line = 140))
    }

    @Test
    fun onAShortScreenTheMessageKeepsALineAndThePickersScroll()
    {
        // A phone on its side with the keyboard up: less room than the pickers alone need.
        assertEquals(140, messageHeight(room = 184, picks = 200, line = 140))
        assertEquals(140, messageHeight(room = 0, picks = 200, line = 140))
    }
}
