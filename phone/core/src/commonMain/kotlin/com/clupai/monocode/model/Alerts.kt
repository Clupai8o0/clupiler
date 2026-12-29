package com.clupai.monocode.model

import com.clupai.monocode.core.ChatsAnswer
import com.clupai.monocode.core.ChatRow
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

internal suspend fun RealPhoneModel.awaitAlert(machineId: String, chatId: String, lookup: suspend () -> ChatRow?): ChatRow? =
    withTimeoutOrNull(10_000) {
        val before = machines.value.firstOrNull { it.current }?.id
        val stopped = { screen.value != Screen.Chats || newSession.value != null ||
            machines.value.firstOrNull { it.current }?.id != before }
        val chats = combine(feed, screen, newSession, machines) { rows, _, _, _ ->
            rows.chats.filter { it.machineId == machineId }
        }.first { stopped() || it.size >= 100 || it.any { chat -> chat.row.id == chatId } }
        if (stopped()) {
            return@withTimeoutOrNull null
        }
        val chat = chats.firstOrNull { it.row.id == chatId }?.row ?: lookup()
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

/** A successful lookup can tell us that somebody already answered. */
class AlertLookup(val text: AlertText?, val paired: Boolean = true)

fun stillWaiting(rows: List<ChatRow>, chatId: String, runId: String, requestId: Long): Boolean
{
    // A full list can leave chats out.
    val row = rows.firstOrNull { it.id == chatId } ?: return rows.size >= 100
    if (!row.needsInput) {
        return false
    }
    val request = row.request ?: return true
    return request.runId == runId && request.requestId.toLong() == requestId
}

/** A single operation at a time, using only the pairings. No board, disk cache or watch. */
class ChatAlerts internal constructor(private val store: PhoneStore, private val connect: (Pairing) -> HostClient)
{
    constructor(store: PhoneStore) : this(store, ::HostClient)

    internal suspend fun row(machine: String, chatId: String): ChatRow? =
        use(machine) { it.only(chatId).chats.singleOrNull { row -> row.id == chatId } }

    private val mutex = Mutex()
    private val closed = CompletableDeferred<Unit>()

    @Throws(Exception::class)
    suspend fun fetch(machine: String, chatId: String, runId: String, requestId: Int): AlertText? =
        lookup(machine, chatId, runId, requestId)?.text

    @Throws(Exception::class)
    suspend fun lookup(machine: String, chatId: String, runId: String, requestId: Int?): AlertLookup? =
        use(machine, missing = AlertLookup(null, paired = false)) { client ->
            requestId?.let { AlertLookup(client.waiting(chatId, runId, it)) }
        }

    @Throws(Exception::class)
    suspend fun check(machine: String, chatId: String, runId: String, requestId: Long): Boolean? =
        use(machine) { stillWaiting(it.only(chatId).chats, chatId, runId, requestId) }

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

    private suspend fun <T> use(machine: String, missing: T? = null, action: suspend (HostClient) -> T?): T?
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
                                ?: return@withLock missing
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

    private suspend fun HostClient.only(chatId: String) =
        ask("chats.list", ChatsAnswer.serializer(), buildJsonObject { put("only", chatId) })

    private suspend fun HostClient.waiting(chatId: String, runId: String, requestId: Int): AlertText?
    {
        if (chatId.isBlank() || runId.isBlank() || requestId < 0) {
            return null
        }
        val list = only(chatId)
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
