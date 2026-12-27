package com.clupai.monocode.core

import kotlinx.serialization.Serializable
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put

@Serializable
private data class ArchiveReceipt(val ok: Boolean)

internal suspend fun HostClient.archiveProject(projectId: String, commandId: String = HostClient.newCommandId())
{
    val receipt = ask("projects.archive", ArchiveReceipt.serializer(), buildJsonObject {
        put("commandId", commandId)
        put("projectId", projectId)
    })
    if (!receipt.ok) {
        throw HostError.Remote("Could not archive this project")
    }
}
