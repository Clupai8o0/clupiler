package com.clupai.monocode.model

import com.clupai.monocode.core.ChatsAnswer
import com.clupai.monocode.core.Decision
import com.clupai.monocode.core.HostClient
import com.clupai.monocode.core.HostDescriptor
import com.clupai.monocode.core.HostJson
import com.clupai.monocode.core.Pairing
import com.clupai.monocode.core.PhoneRight
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.coroutineScope
import kotlinx.coroutines.currentCoroutineContext
import kotlinx.coroutines.ensureActive
import kotlinx.coroutines.flow.combine
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.job
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import kotlinx.coroutines.withTimeoutOrNull
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put

internal val SavedMachine.environment: String?
    get() = pairing.relay?.environment?.ifBlank { null } ?: host?.environmentId

internal suspend fun RealPhoneModel.awaitAlert(machineId: String, chatId: String): FeedChat? =
    withTimeoutOrNull(10_000) {
        val before = machines.value.firstOrNull { it.current }?.id
        val stopped = { screen.value != Screen.Chats || newSession.value != null ||
            machines.value.firstOrNull { it.current }?.id != before }
        val chat = combine(feed, screen, newSession, machines) { rows, _, _, _ ->
            rows.chats.firstOrNull { it.machineId == machineId && it.row.id == chatId }
        }.first { it != null || stopped() }
        chat?.takeUnless { stopped() }
    }

private fun PhoneStore.savedMachines(): List<SavedMachine>
{
    val pairing = get("pairing")?.let { HostJson.decodeFromString<Pairing>(it) } ?: return emptyList()
    val host = get("host")?.let { HostJson.decodeFromString<HostDescriptor>(it) }
    val others = get("others")?.let { HostJson.decodeFromString<List<SavedMachine>>(it) }.orEmpty()
    return others + SavedMachine(get("cacheId").orEmpty(), pairing, host)
}

class AlertText(val title: String, val text: String, val kind: String, val canAnswer: Boolean)

/** A single operation at a time, using only the pairings. No board, disk cache or watch. */
class ChatAlerts internal constructor(private val store: PhoneStore, private val connect: (Pairing) -> HostClient)
{
    constructor(store: PhoneStore) : this(store, ::HostClient)

    private val mutex = Mutex()
    private val closed = CompletableDeferred<Unit>()

    @Throws(Exception::class)
    suspend fun fetch(machine: String, chatId: String, runId: String, requestId: Int): AlertText? =
        use(machine) { it.waiting(chatId, runId, requestId) }

    @Throws(Exception::class)
    suspend fun answer(
        machine: String,
        chatId: String,
        runId: String,
        requestId: Int,
        allow: Boolean,
        shown: String,
    ): Boolean =
        use(machine) { client ->
            // A request can change under the same ids. Only what the alert said may be answered from it.
            if (client.waiting(chatId, runId, requestId)?.takeIf { it.text == shown }?.canAnswer != true) {
                return@use false
            }
            val decision = if (allow) Decision.Allow else Decision.Deny
            client.approve(chatId, runId, requestId, decision).sessionId == chatId
        } ?: false

    fun close()
    {
        closed.complete(Unit)
    }

    private suspend fun <T> use(machine: String, action: suspend (HostClient) -> T?): T?
    {
        if (machine.isBlank() || closed.isCompleted) {
            return null
        }
        return try {
            withTimeoutOrNull(20_000) {
                coroutineScope {
                    val work = coroutineContext.job
                    val stop = closed.invokeOnCompletion { work.cancel() }
                    try {
                        mutex.withLock {
                            ensureActive()
                            val saved = store.savedMachines().singleOrNull { it.environment == machine }
                                ?: return@withLock null
                            val client = connect(saved.pairing)
                            try {
                                // A direct address may have been reassigned since the phone paired.
                                if (saved.pairing.relay?.environment.isNullOrBlank() &&
                                    client.describe().environmentId != machine) {
                                    return@withLock null
                                }
                                action(client)
                            } finally {
                                client.rest()
                            }
                        }
                    } finally {
                        stop.dispose()
                    }
                }
            }
        } catch (_: Exception) {
            currentCoroutineContext().ensureActive()
            null
        }
    }

    private suspend fun HostClient.waiting(chatId: String, runId: String, requestId: Int): AlertText?
    {
        if (chatId.isBlank() || runId.isBlank() || requestId < 0) {
            return null
        }
        val list = ask("chats.list", ChatsAnswer.serializer(), buildJsonObject { put("only", chatId) })
        val row = list.chats.singleOrNull { it.id == chatId && it.needsInput } ?: return null
        val request = row.request ?: return null
        if (request.runId != runId || request.requestId != requestId || row.runId != null && row.runId != runId) {
            return null
        }
        val text = when (request.kind) {
            "approval" -> listOfNotNull(request.title, request.detail).filter { it.isNotBlank() }.joinToString("\n")
            "question" -> request.question?.prompt ?: request.title.ifBlank {
                if (request.count > 1) "${request.count} questions" else "It has a question for you."
            }
            else -> return null
        }
        val canAnswer = request.kind == "approval" && request.title.isNotBlank() && !request.cut &&
            request.count == 1 && PhoneRight.CHAT in list.rights
        return AlertText(row.title, text, request.kind, canAnswer)
    }
}
