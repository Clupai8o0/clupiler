package com.clupai.monocode.model

val LiveSite.url: String get() = "http://localhost:$port/"

/** What runs there, like "node in web". */
val LiveSite.detail: String get() = listOf(name, folder).filter { it.isNotBlank() }.joinToString(" in ")

/** A running site has a row of its own. An address of one of its pages stays in the list. */
fun ChatItems.linksBesides(sites: List<LiveSite>): List<ChatItem>
{
    val running = sites.map { "http://localhost:${it.port}" }
    return links.filterNot { it.url?.let(::liveAddress)?.second?.removeSuffix("/") in running }
}
