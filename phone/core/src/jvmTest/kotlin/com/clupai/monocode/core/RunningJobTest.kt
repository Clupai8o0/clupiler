package com.clupai.monocode.core

import kotlinx.coroutines.channels.Channel
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.withTimeout
import org.junit.Assert.*
import org.junit.Rule
import org.junit.Test
import org.junit.rules.TemporaryFolder

class RunningJobTest
{
    @get:Rule val folder = TemporaryFolder()
    private val job = RunningJob("job", "Build", "shell", 1000)

    @Test fun oldAndNewJobRowsUseTheSameWireFormat()
    {
        val old = """{"id":"job","name":"Build","kind":"shell","startedAt":1000}"""
        val decoded = HostJson.decodeFromString<RunningJob>(old)
        assertNull(decoded.harness)
        assertNull(decoded.task)
        assertEquals(old, HostJson.encodeToString(decoded))
        val newer = """{"id":"r","name":"Grok 4.7","kind":"agent","startedAt":1000,
            "harness":"grok","task":"review","future":{"extra":true}}"""
        val run = HostJson.decodeFromString<RunningJob>(newer)
        assertEquals(RunningJob("r", "Grok 4.7", "agent", 1000, "grok", "review"), run)
        assertEquals("Reviewing · 1s", run.detail(2000))
        assertEquals("Building · 1s", run.copy(task = "build").detail(2000))
        assertEquals("Working · 1s", run.copy(task = "ask").detail(2000))
        assertEquals("Agent · 1s", run.copy(task = null).detail(2000))
        assertEquals("Shell · 1s", decoded.detail(2000))
    }

    @Test fun liveListSurvivesTurnEndUntilRemovedByMetadataAlone() = runBlocking {
        val row = HostJson.encodeToString(job)
        val work = """"running":[$row,$row],"""
        val replies = listOf(
            DESCRIPTOR,
            snapshot().replace(""""title":""", work + """"title":"""),
            delta().replace(""""title":""", work + """"title":"""),
            """{"kind":"delta","base":2,"value":{"projectId":"p","revision":3,"status":"idle","updatedAt":456,
                "session":{"id":"s"}},"blockIds":["a","b"],"blocks":[]}""",
            snapshot(),
        ).iterator()
        val client = HostClient(Pairing("https://hub.invalid", "token"), object : HubTransport {
            override suspend fun post(url: String, token: String, body: String, readTimeoutMs: Long) = HubAnswer(200, result(replies.next()))
        })
        val active = applySync(null, client.sync("s", null))
        assertEquals(listOf(job), active.meta.running)
        val idle = applySync(active, client.sync("s", 1))
        assertEquals("idle", idle.status)
        assertEquals(listOf(job), idle.meta.running)
        val gone = applySync(idle, client.sync("s", 2))
        assertTrue(gone.meta.running.isEmpty())
        assertEquals(idle.blocks, gone.blocks)
        // An old host can still be busy without announcing any job.
        val old = applySync(null, client.sync("s", null))
        assertTrue(old.meta.busy)
        assertTrue(old.meta.running.isEmpty())
    }

    @Test fun cachedWorkIsNeverRestoredAsLive()
    {
        val cache = DiskCache(folder.newFolder())
        val live = session().copy(meta = SessionMeta("s", running = listOf(job)))
        cache.putSession(live)
        val cached = cache.session("s")!!
        assertTrue(cached.meta.running.isEmpty())
        assertEquals(-1L, cached.revision)
        assertEquals(live.blocks, cached.blocks)
        assertEquals(listOf(job), live.meta.running)
    }

    @Test fun aRestartOrLostLinkRequiresFreshEvidenceEvenAtTheSameRevision() = runBlocking {
        val answers = Channel<HubAnswer>(Channel.UNLIMITED)
        val requests = Channel<String>(Channel.UNLIMITED)
        val client = HostClient(Pairing("https://hub.invalid", "token"), object : HubTransport {
            override suspend fun post(url: String, token: String, body: String, readTimeoutMs: Long): HubAnswer
            {
                requests.send(body)
                return answers.receive()
            }
        })
        val live = LiveSession(client, "s", this)
        val row = HostJson.encodeToString(job)
        val active = snapshot().replace(""""title":""", """"running":[$row],"title":""")
        live.start(session().copy(meta = SessionMeta("s", running = listOf(job))))
        try {
            withTimeout(5000) {
                assertTrue(live.state.value!!.meta.running.isEmpty())
                assertTrue(requests.receive().contains("environment.describe"))
                answers.send(HubAnswer(200, result(DESCRIPTOR)))
                assertFalse(parseObject(requests.receive()).params().containsKey("revision"))
                answers.send(HubAnswer(200, result(active)))
                assertTrue(requests.receive().contains("sessions.watch"))
                assertEquals(listOf(job), live.state.value!!.meta.running)
                answers.send(HubAnswer(200, result(watchResult())))
                assertTrue(requests.receive().contains("sessions.watch"))
                answers.send(HubAnswer(200, result(watchResult(bootId = "new"))))
                assertFalse(parseObject(requests.receive()).params().containsKey("revision"))
                assertTrue(live.state.value!!.meta.running.isEmpty())
                answers.send(HubAnswer(200, result(active)))
                assertTrue(requests.receive().contains("sessions.watch"))
                assertEquals(listOf(job), live.state.value!!.meta.running)
                answers.send(HubAnswer(401, "{}"))
                live.link.first { it == Link.Unauthorized }
                assertTrue(live.state.value!!.meta.running.isEmpty())
            }
        } finally {
            live.stop()
        }
    }

    @Test fun labelsAndElapsedTimeUseThePhoneClock()
    {
        assertEquals("1 background job running", runningLabel(1))
        assertEquals("2 background jobs running", runningLabel(2))
        assertEquals("0s", job.elapsed(500))
        assertEquals("59s", job.elapsed(60_999))
        assertEquals("1m 00s", job.elapsed(61_000))
        assertEquals("1h 02m", job.elapsed(3_721_000))
    }
}
