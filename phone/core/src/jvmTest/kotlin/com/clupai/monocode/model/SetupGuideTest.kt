package com.clupai.monocode.model

import com.clupai.monocode.core.ChatRow
import com.clupai.monocode.core.Link
import com.clupai.monocode.model.ChatsFirstTest.Machine
import java.util.concurrent.CountDownLatch
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.delay
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.test.StandardTestDispatcher
import kotlinx.coroutines.test.resetMain
import kotlinx.coroutines.test.setMain
import kotlinx.coroutines.withTimeout
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertSame
import org.junit.Assert.assertTrue
import org.junit.Rule
import org.junit.Test
import org.junit.rules.TemporaryFolder

@OptIn(ExperimentalCoroutinesApi::class)
class SetupGuideTest
{
    @get:Rule val folder = TemporaryFolder()
    private val main = StandardTestDispatcher()
    private val store = Store()
    private val mac = FeedMachine("m", "Mac", Link.Online, outdated = false, loaded = true)

    private class Store : PhoneStore
    {
        val saved = mutableMapOf<String, String?>()
        val writes = mutableListOf<String>()
        var locked = false

        override fun get(key: String) = saved[key]

        override fun put(values: Map<String, String?>)
        {
            values["setupGuide"]?.let {
                writes.add(it)
                check(!locked)
            }
            saved.putAll(values)
        }

        override fun clear() = saved.clear()
    }

    private suspend fun until(ready: () -> Boolean)
    {
        withTimeout(5_000) {
            while (true) {
                main.scheduler.runCurrent()
                if (ready()) {
                    return@withTimeout
                }
                delay(5)
            }
        }
    }

    private fun withPhone(chatsFirst: Boolean = true, check: suspend (RealPhoneModel) -> Unit) = runBlocking {
        Dispatchers.setMain(main)
        try {
            val phone = RealPhoneModel(store, folder.root.path, chatsFirst = chatsFirst)
            try {
                check(phone)
            } finally {
                var paused = false
                phone.pause { paused = true }
                until { paused }
            }
        } finally {
            Dispatchers.resetMain()
        }
    }

    private suspend fun pair(phone: RealPhoneModel, machine: Machine)
    {
        phone.resume()
        phone.pair(machine.url, "a".repeat(43), "Phone")
        until { !phone.pairingBusy.value && phone.feed.value.machines.singleOrNull()?.loaded == true }
    }

    @Test fun firstRunSurvivesPairingAndRestartUntilSkipped()
    {
        Machine("Mac").use { machine ->
            withPhone { phone ->
                assertEquals(SetupGuide(), phone.setupGuide.value)
                assertEquals(listOf("active"), store.writes)
                pair(phone, machine)
                assertEquals(SetupGuide("Connected to Mac", "1 project ready"), phone.setupGuide.value)
            }
            withPhone { phone ->
                assertNotNull(phone.setupGuide.value)
                until { phone.setupGuide.value?.projects == "1 project ready" }
                phone.skipSetup()
                phone.skipSetup()
                assertNull(phone.setupGuide.value)
            }
            withPhone { phone ->
                until { phone.feed.value.machines.single().loaded }
                assertNull(phone.setupGuide.value)
                assertEquals(listOf("active", "done"), store.writes)
                phone.unpair()
                until { phone.screen.value == Screen.Pair }
                assertNull(phone.setupGuide.value)
                assertEquals("done", store.get("setupGuide"))
            }
            withPhone { assertNull(it.setupGuide.value) }
        }
    }

    @Test fun existingPairingsAndUnknownStatesDoNotStartOrWriteAGuide()
    {
        val feed = Feed(machines = listOf(mac))
        val existing = SetupProgress(store, paired = true)
        existing.read(feed)
        assertNull(existing.guide.value)
        store.saved["setupGuide"] = "future"
        withPhone { phone ->
            assertNull(phone.setupGuide.value)
            assertTrue(store.writes.isEmpty())
        }
    }

    @Test fun noBoardNeverShowsOrWritesTheGuide() = withPhone(chatsFirst = false) { phone ->
        assertNull(phone.setupGuide.value)
        phone.showSetup()
        assertNull(phone.setupGuide.value)
        phone.skipSetup()
        assertTrue(store.writes.isEmpty())
    }

    @Test fun aFailedWriteLeavesTheChoiceInMemoryWithoutANotice()
    {
        store.locked = true
        withPhone { phone ->
            assertEquals(SetupGuide(), phone.setupGuide.value)
            assertNull(phone.notice.value)
            phone.skipSetup()
            main.scheduler.runCurrent()
            assertNull(phone.setupGuide.value)
            assertNull(phone.notice.value)
            assertNull(store.get("setupGuide"))
            assertEquals(listOf("active", "done"), store.writes)
        }
    }

    @Test fun aComputerWithChatsStillGetsTheWholeSetup()
    {
        Machine("Mac").use { machine ->
            val gate = CountDownLatch(1)
            machine.holdList = gate
            machine.rows = listOf(machine.row("old", 1))
            withPhone { phone ->
                phone.resume()
                phone.pair(machine.url, "a".repeat(43), "Phone")
                try {
                    until { machine.count("chats.list") > 0 }
                    assertEquals(Screen.Chats, phone.screen.value)
                    // Up before the first list too, so Chats never flashes by.
                    assertEquals("Connected to Mac", phone.setupGuide.value?.connected)
                } finally {
                    gate.countDown()
                }
                until { phone.feed.value.earlier.isNotEmpty() }
                assertEquals("Connected to Mac", phone.setupGuide.value?.connected)
                assertEquals(listOf("active"), store.writes)
                phone.skipSetup()
                assertNull(phone.setupGuide.value)
                phone.showSetup()
                assertEquals("Connected to Mac", phone.setupGuide.value?.connected)
            }
            withPhone { phone ->
                assertNotNull(phone.setupGuide.value)
                until { phone.feed.value.earlier.isNotEmpty() }
                assertNotNull(phone.setupGuide.value)
                phone.unpair()
                until { phone.screen.value == Screen.Pair }
                assertNull(phone.setupGuide.value)
                assertEquals("done", store.get("setupGuide"))
            }
        }
    }

    @Test fun setupShowsWhileMachinesLoadAndOnlyFullControlOffersAdd()
    {
        val setup = SetupProgress(store, paired = false)
        val waiting = mac.copy(id = "p", name = "Pi", loaded = false, link = Link.Connecting)
        setup.read(Feed(machines = listOf(waiting)))
        assertEquals(SetupGuide("Connected to Pi"), setup.guide.value)
        setup.read(Feed(machines = listOf(waiting.copy(link = Link.Offline("asleep")), mac)))
        assertEquals(SetupGuide("Connected to 2 machines"), setup.guide.value)
        setup.read(Feed(machines = listOf(waiting, mac)))
        assertEquals(SetupGuide("Connected to 2 machines"), setup.guide.value)
        val feed = Feed(machines = listOf(waiting, mac.copy(full = true)))
        setup.read(feed)
        assertEquals(SetupGuide("Connected to 2 machines", mayAddProject = true), setup.guide.value)
        setup.read(feed.copy(projects = demoFeed(0).projects.take(3)))
        assertEquals("3 projects ready", setup.guide.value?.projects)
        store.clear()
        setup.afterClear()
        assertEquals(SetupGuide(), setup.guide.value)
        assertEquals("active", store.get("setupGuide"))
    }

    @Test fun chatsNeverEndSetupAndFeedUpdatesDoNotWrite()
    {
        val chat = FeedChat("m", "Mac", null, ChatRow("s", "p"), finished = false, offline = false, answering = false)
        val empty = Feed(machines = listOf(mac))
        val rows = listOf(chat)
        for (feed in listOf(empty.copy(needsYou = rows), empty.copy(working = rows),
            empty.copy(pinned = rows), empty.copy(earlier = rows))) {
            val saved = Store()
            val setup = SetupProgress(saved, paired = false)
            setup.read(empty)
            assertNotNull(setup.guide.value)
            setup.read(feed)
            assertNotNull(setup.guide.value)
            setup.finish()
            setup.read(empty)
            assertNull(setup.guide.value)
            setup.show(feed)
            val replay = setup.guide.value
            assertNotNull(replay)
            repeat(20) {
                setup.read(feed.copy(working = listOf(chat.copy(row = chat.row.copy(line = "update $it")))))
                assertSame(replay, setup.guide.value)
            }
            setup.show(feed)
            setup.finish()
            setup.read(feed)
            assertNull(setup.guide.value)
            assertEquals(listOf("active", "done", "again", "done"), saved.writes)
        }
    }

    @Test fun longNamesBreakIntoEvenLinesAndKeepEveryLetter()
    {
        fun page(name: String) = posterLines(name, POSTER_PAGE)
        assertEquals(listOf("proj"), page("proj"))
        assertEquals(listOf("Samridhs-", "MacBook-", "Pro.local"), page("Samridhs-MacBook-Pro.local"))
        assertEquals(listOf("Sam's", "MacBook", "Pro"), page("Sam's MacBook Pro"))
        assertEquals(listOf("my-", "website"), page("my-website"))
        assertEquals(listOf("unbreakablename"), page("unbreakablename"))
        assertEquals(listOf("----------"), page("----------"))
        assertTrue(page("a b c d e f g h i j k l m n o p q r s t u v w x y z").size <= 4)
        assertEquals(listOf("Samridhs-MacBook-", "Pro.local"), posterLines("Samridhs-MacBook-Pro.local", POSTER_WALL))
        for (name in listOf("one_two-three.four", " spaced  out name ", "-lead-and-trail-", "x".repeat(40) + " y")) {
            assertEquals(name.filterNot(Char::isWhitespace), page(name).joinToString("").filterNot(Char::isWhitespace))
        }
    }

    @Test fun startersOnlyReplaceUntouchedSuggestionsAndNeverSend()
    {
        Machine("Mac").use { machine ->
            withPhone { phone ->
                val (first, second, third) = SETUP_STARTERS
                phone.saveDraft(NEW_CHAT, "  ")
                phone.openStarter(first)
                assertEquals("  ", phone.draft(NEW_CHAT))
                assertNull(phone.newSession.value)
                pair(phone, machine)
                phone.openStarter(first)
                val sheet = phone.newSession.value!!
                assertEquals(first.message, phone.draft(sheet.draftKey))
                phone.openStarter(second)
                assertSame(sheet, phone.newSession.value)
                assertEquals(first.message, phone.draft(NEW_CHAT))
                phone.closeNewSession()
                phone.openStarter(second)
                assertEquals(second.message, phone.draft(NEW_CHAT))
                val mine = second.message + " "
                phone.saveDraft(NEW_CHAT, mine)
                phone.closeNewSession()
                phone.openStarter(third)
                until { phone.newSession.value?.pick != null }
                assertEquals(mine, phone.draft(NEW_CHAT))
                assertEquals(Screen.Chats, phone.screen.value)
                assertTrue(machine.commands().isEmpty())
                assertNotNull(phone.setupGuide.value)
            }
        }
    }

    @Test fun aStarterCanUseTheFirstProjectWhileAnotherMachineIsLoading()
    {
        Machine("Mac").use { first ->
            Machine("Pi").use { second ->
                withPhone { phone ->
                    pair(phone, first)
                    val gate = CountDownLatch(1)
                    second.holdList = gate
                    phone.pair(second.url, "a".repeat(43), "Phone")
                    try {
                        until { second.count("chats.list") > 0 }
                        assertEquals("1 project ready", phone.setupGuide.value?.projects)
                        phone.openStarter(SETUP_STARTERS.last())
                        assertEquals(first.project, phone.newSession.value?.project?.project?.id)
                        phone.closeNewSession()
                    } finally {
                        gate.countDown()
                    }
                    until { phone.setupGuide.value?.projects == "2 projects ready" }
                    val other = phone.feed.value.projects.first { it.project.id == second.project && it.machine == "Pi" }
                    phone.openStarter(SETUP_STARTERS.last(), other)
                    assertEquals(other.machineId, phone.newSession.value?.project?.machineId)
                }
            }
        }
    }

    @Test fun aRefusedStartKeepsReplayAndAnOpenedChatEndsItBeforeTheNextList()
    {
        Machine("Mac").use { machine ->
            withPhone { phone ->
                pair(phone, machine)
                phone.showSetup()
                phone.openStarter(SETUP_STARTERS.first())
                until { phone.newSession.value?.let { !it.loading && it.pick != null } == true }
                machine.refuse = true
                phone.startNewSession(phone.draft(NEW_CHAT))
                until { phone.newSession.value?.error != null }
                assertNotNull(phone.setupGuide.value)
                machine.refuse = false
                phone.startNewSession(phone.draft(NEW_CHAT))
                until { phone.screen.value is Screen.Chat }
                assertTrue(phone.feed.value.chats.isEmpty())
                assertNull(phone.setupGuide.value)
                assertEquals("done", store.get("setupGuide"))
            }
        }
    }
}
