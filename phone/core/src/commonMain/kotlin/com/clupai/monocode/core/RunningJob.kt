package com.clupai.monocode.core

import kotlinx.serialization.Serializable

@Serializable
data class RunningJob(
    val id: String,
    val name: String,
    val kind: String,
    val startedAt: Long,
    val harness: String? = null,
    val task: String? = null,
) {
    fun detail(nowMs: Long): String
    {
        val label = when (task) {
            "review" -> "Reviewing"
            "build" -> "Building"
            "ask" -> "Working"
            else -> kind.replaceFirstChar { it.uppercase() }
        }
        return "$label · ${elapsed(nowMs)}"
    }

    fun elapsed(nowMs: Long): String
    {
        val seconds = (nowMs - startedAt).coerceAtLeast(0) / 1000
        val minutes = seconds / 60
        return when {
            seconds < 60 -> "${seconds}s"
            minutes < 60 -> "${minutes}m ${(seconds % 60).toString().padStart(2, '0')}s"
            else -> "${minutes / 60}h ${(minutes % 60).toString().padStart(2, '0')}m"
        }
    }
}

fun runningLabel(count: Int): String =
    if (count == 1) "1 background job running" else "$count background jobs running"

/** Never restore a live claim from disk or a lost connection. Ask for a fresh snapshot on return. */
internal fun HostSession.withoutRunning(): HostSession =
    if (meta.running.isEmpty()) this else copy(meta = meta.copy(running = emptyList()), revision = -1)
