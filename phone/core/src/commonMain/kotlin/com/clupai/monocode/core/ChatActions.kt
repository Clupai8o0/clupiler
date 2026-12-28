package com.clupai.monocode.core

import kotlinx.serialization.Serializable
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put

internal data class ChatHit(val row: ChatRow, val match: String?)

internal sealed interface ChatChange
{
    data class Rename(val title: String) : ChatChange
    data class Pin(val pinned: Boolean) : ChatChange
    data object Archive : ChatChange

    fun apply(row: ChatRow): ChatRow? = when (this) {
        is Rename -> row.copy(title = title)
        is Pin -> row.copy(pinned = pinned)
        Archive -> null
    }

    fun apply(row: SessionSummary): SessionSummary? = when (this) {
        is Rename -> row.copy(title = title)
        is Pin -> row.copy(pinned = pinned)
        Archive -> null
    }
}

internal fun List<SessionSummary>.changed(row: ChatRow, change: ChatChange): List<SessionSummary> =
    mapNotNull { if (it.id == row.id && it.projectId == row.projectId) change.apply(it) else it }.pinsFirst()

internal fun List<SessionSummary>.pinsFirst() =
    sortedWith(compareByDescending<SessionSummary> { it.pinned }.thenByDescending { it.updatedAt })

@Serializable
private data class UpdateReceipt(val ok: Boolean)

internal suspend fun HostClient.updateChat(row: ChatRow, change: ChatChange)
{
    val receipt = ask("sessions.update", UpdateReceipt.serializer(), buildJsonObject {
        put("commandId", HostClient.newCommandId())
        put("sessionId", row.id)
        put("projectId", row.projectId)
        when (change) {
            is ChatChange.Rename -> put("title", change.title)
            is ChatChange.Pin -> put("pinned", change.pinned)
            ChatChange.Archive -> put("archived", true)
        }
    })
    if (!receipt.ok) {
        throw HostError.Remote("Could not change this chat")
    }
}
