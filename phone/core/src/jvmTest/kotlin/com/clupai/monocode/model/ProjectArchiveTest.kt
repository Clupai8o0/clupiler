package com.clupai.monocode.model

import com.clupai.monocode.core.ChatRow
import com.clupai.monocode.core.ChatsAnswer
import com.clupai.monocode.core.DESCRIPTOR
import com.clupai.monocode.core.HostClient
import com.clupai.monocode.core.HostError
import com.clupai.monocode.core.HostJson
import com.clupai.monocode.core.HostProject
import com.clupai.monocode.core.HubAnswer
import com.clupai.monocode.core.HubTransport
import com.clupai.monocode.core.Link
import com.clupai.monocode.core.MachineChats
import com.clupai.monocode.core.Pairing
import com.clupai.monocode.core.ProjectMachine
import com.clupai.monocode.core.params
import com.clupai.monocode.core.parseObject
import com.clupai.monocode.core.result
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.awaitCancellation
import kotlinx.coroutines.cancel
import kotlinx.coroutines.channels.Channel
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.withTimeout
import kotlinx.serialization.encodeToString
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.jsonPrimitive
import org.junit.Assert.*
import org.junit.Test

class ProjectArchiveTest
{
    private class Machine(val name: String = "Hub", online: Boolean = true) : HubTransport
    {
        val project = HostProject("node:mac:one", "/not/on/phone", "yap", ProjectMachine("mac", "Laptop", online))
        val chat = ChatRow("old", project.id)
        val machine = BoardMachine(name, name, HostClient(Pairing("mock", "", name), this))
        val requests = Channel<JsonObject>(Channel.UNLIMITED)
        val answer = CompletableDeferred<HubAnswer>()
        val stale = CompletableDeferred<Unit>()
        val listing = CompletableDeferred<Unit>()
        @Volatile var archived = false
        @Volatile var disconnected = false
        @Volatile var holdNext = false

        override suspend fun post(url: String, token: String, body: String, readTimeoutMs: Long): HubAnswer
        {
            val request = parseObject(body)
            return when (request.getValue("method").jsonPrimitive.content) {
                "environment.describe" -> HubAnswer(200, result(DESCRIPTOR))
                "sessions.watch" -> awaitCancellation()
                "chats.list" -> {
                    if (disconnected) {
                        throw HostError.Network("Offline")
                    }
                    val rows = if (archived) ChatsAnswer("boot", 2) else ChatsAnswer(
                        "boot", 1, listOf(project), listOf(chat.id), listOf(chat), rights = setOf("chat"),
                    )
                    if (holdNext) {
                        holdNext = false
                        listing.complete(Unit)
                        stale.await()
                    }
                    HubAnswer(200, result(HostJson.encodeToString(rows)))
                }
                "projects.archive" -> {
                    requests.send(request.params())
                    answer.await()
                }
                else -> error(body)
            }
        }
    }

    private fun checkBoard(vararg hosts: Machine, test: suspend (ChatBoard, Channel<String>, Channel<MachineChats>) -> Unit)
    {
        runBlocking {
            val scope = CoroutineScope(coroutineContext + SupervisorJob())
            val failures = Channel<String>(Channel.UNLIMITED)
            val saved = Channel<MachineChats>(Channel.UNLIMITED)
            val board = ChatBoard(scope, read = { null }, save = { _, chats -> saved.send(chats) },
                failed = { failures.trySend(it) })
            try {
                board.show(hosts.map { it.machine })
                board.start()
                withTimeout(5000) {
                    board.state.first { it.machines.all { machine -> machine.link == Link.Online } }
                    test(board, failures, saved)
                }
            } finally {
                board.stop()
                scope.cancel()
            }
        }
    }

    @Test
    fun `uses only ids on the chosen machine once, keeps its row until success and ignores a late list`()
    {
        val first = Machine()
        val second = Machine("Other")
        checkBoard(first, second) { board, failures, saved ->
            val row = board.state.value.projects.single { it.machineId == first.name }
            first.holdNext = true
            board.refresh()
            first.listing.await()
            board.archive(row)
            board.archive(row)
            val params = first.requests.receive()
            assertEquals(setOf("projectId", "commandId"), params.keys)
            assertEquals(JsonPrimitive(row.project.id), params["projectId"])
            assertTrue(params.getValue("commandId").jsonPrimitive.content.isNotBlank())
            assertEquals(2, board.state.value.projects.size)
            assertEquals(2, board.state.value.earlier.size)
            first.archived = true
            first.answer.complete(HubAnswer(200, result("""{"ok":true}""")))
            val after = board.state.first { it.projects.size == 1 }
            assertEquals(second.name, after.projects.single().machineId)
            assertEquals(second.name, after.earlier.single().machineId)
            first.stale.complete(Unit)
            while (saved.receive().projects.isNotEmpty()) { /* wait for the confirmed cache write */ }
            assertTrue(board.projects(first.name)!!.isEmpty())
            assertTrue(first.requests.tryReceive().isFailure)
            assertTrue(second.requests.tryReceive().isFailure)
            assertTrue(failures.tryReceive().isFailure)
            // A later list can legitimately bring the project and its chat back.
            first.archived = false
            board.refresh()
            board.state.first { it.projects.size == 2 && it.earlier.size == 2 }
        }
    }

    @Test
    fun `a list published before the receipt cannot remove the waiting project`()
    {
        val host = Machine()
        checkBoard(host) { board, failures, _ ->
            val row = board.state.value.projects.single()
            board.archive(row)
            host.requests.receive()
            host.archived = true
            board.refresh()
            board.state.first { it.earlier.isEmpty() }
            assertEquals(row.project, board.state.value.projects.single().project)
            host.answer.complete(HubAnswer(200, result("""{"ok":true}""")))
            board.state.first { it.projects.isEmpty() }
            assertTrue(failures.tryReceive().isFailure)
        }
    }

    @Test
    fun `a failed receipt refreshes a row kept while the project disappeared from the list`()
    {
        val host = Machine()
        checkBoard(host) { board, failures, _ ->
            val row = board.state.value.projects.single()
            board.archive(row)
            host.requests.receive()
            host.archived = true
            board.refresh()
            board.state.first { it.earlier.isEmpty() }
            assertEquals(row.project, board.state.value.projects.single().project)
            host.answer.complete(HubAnswer(403, """{"error":"Too late"}"""))
            assertEquals("Too late", failures.receive())
            board.state.first { it.projects.isEmpty() }
        }
    }

    @Test
    fun `keeps the row on errors and names the Mac when either kind of old engine refuses the method`()
    {
        val update = "Update MonoCode on Laptop to archive from the phone"
        val busy = "A chat is still running in this project"
        val open = "Open MonoCode on Laptop to archive this project"
        val denied = "This phone is not allowed to send messages"
        for ((sentence, expected) in listOf(busy to busy, open to open, denied to denied,
            "Unsupported host method" to update, "This can only be done on the computer" to update)) {
            val host = Machine()
            checkBoard(host) { board, failures, _ ->
                val before = board.state.value
                board.archive(before.projects.single())
                host.answer.complete(HubAnswer(403, """{"error":"$sentence"}"""))
                assertEquals(expected, failures.receive())
                assertEquals(before, board.state.value)
            }
        }
    }

    @Test
    fun `offline window and disconnected feed never queue an archive for reconnect`()
    {
        for (online in listOf(false, true)) {
            val host = Machine(online = online)
            checkBoard(host) { board, failures, _ ->
                if (online) {
                    host.disconnected = true
                    board.refresh()
                    board.state.first { it.machines.single().link is Link.Offline }
                }
                board.archive(board.state.value.projects.single())
                assertEquals("Open MonoCode on Laptop to archive this project", failures.receive())
                host.disconnected = false
                board.refresh()
                board.state.first { it.machines.single().link == Link.Online }
                assertEquals(1, board.state.value.projects.size)
                assertTrue(host.requests.tryReceive().isFailure)
            }
        }
    }

    @Test
    fun `an invalid or negative receipt cannot remove a row`()
    {
        for (value in listOf("{}", """{"ok":false}""")) {
            val host = Machine()
            checkBoard(host) { board, failures, _ ->
                board.archive(board.state.value.projects.single())
                host.answer.complete(HubAnswer(200, result(value)))
                assertTrue(failures.receive().isNotBlank())
                assertEquals(1, board.state.value.projects.size)
            }
        }
    }
}
