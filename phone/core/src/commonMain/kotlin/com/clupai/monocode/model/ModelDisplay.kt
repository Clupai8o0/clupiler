package com.clupai.monocode.model

import com.clupai.monocode.core.HostAgent
import com.clupai.monocode.core.ModelCatalog
import com.clupai.monocode.core.agentName
import com.clupai.monocode.core.isAddedAgentId

/** Display name from a catalog row, or a tidied id when the catalog is missing. */
fun modelDisplayName(catalog: ModelCatalog?, harness: String, modelId: String?): String
{
    val id = modelId?.trim().orEmpty()
    if (id.isEmpty()) {
        return ""
    }
    catalog?.models[harness]?.find { it.id == id }?.name?.let { return it }
    return tidyModelId(id, harness)
}

private fun tidyModelId(id: String, harness: String): String
{
    var rest = id
    for (prefix in listOf("$harness:", "$harness-")) {
        if (rest.startsWith(prefix, ignoreCase = true)) {
            rest = rest.drop(prefix.length)
        }
    }
    // `opus-5-5` is version 5.5.
    rest = rest.replace(Regex("(?<=\\b\\d)-(?=\\d\\b)"), ".").replace('-', ' ').replace('_', ' ')
    val words = rest.split(Regex("\\s+")).filter { it.isNotEmpty() }
    if (words.isEmpty()) {
        return id
    }
    return words.joinToString(" ") { word ->
        if (word.lowercase() in ACRONYMS) word.uppercase() else word.replaceFirstChar(Char::titlecase)
    }
}

private val ACRONYMS = setOf("gpt", "glm", "oss")

/** The effort a session runs at, whatever its agent calls that setting. Null when it has none. */
fun sessionEffort(settings: Map<String, String>): String?
{
    val values = settings.entries.associate { it.key.lowercase() to it.value }
    return EFFORT_IDS.firstNotNullOfOrNull { id -> values[id]?.takeIf { it.isNotBlank() && it !in SWITCH_VALUES } }
}

/** `EFFORT_SETTING_IDS` in the Mac's `models.ts`: Cursor's Gemini says `reasoning_effort`, Pi and OMP
 * say `thinking`, OpenCode says `variant`. */
private val EFFORT_IDS = listOf("effort", "reasoningeffort", "reasoning_effort", "reasoning", "thinking", "variant")

/** Claude and Cursor also have an on/off setting called `thinking`, which is not an effort. */
private val SWITCH_VALUES = setOf("true", "false")

/** `HARNESS_TITLE` in the Mac's `session.ts`: the title of a chat nobody has named yet. */
private val HARNESS_TITLES = mapOf(
    "claude" to "Claude Code",
    "codex" to "Codex",
    "cursor" to "Cursor",
    "grok" to "Grok Build",
    "opencode" to "OpenCode",
    "pi" to "Pi",
    "omp" to "omp",
    "fx" to "fx",
    "hermes" to "Hermes Agent",
    "antigravity" to "Antigravity",
    "devin" to "Devin",
    "deepseek" to "DeepSeek",
)

/** Same title rule as the Mac tab strip, then strip Markdown marks for phone rows. */
fun sessionDisplayTitle(title: String, harness: String): String = sessionDisplayTitle(title, harness, emptyList())

fun sessionDisplayTitle(title: String, harness: String, agents: List<HostAgent>): String
{
    // The Mac stores `codex · Title`, with the agent's id in front. A chat bar can open before it knows the agent.
    var text = title.trim()
    val id = harness.ifEmpty {
        HARNESS_TITLES.entries.firstOrNull { (id, name) -> text == id || text == name || text.startsWith("$id · ") }?.key
            ?: agents.firstOrNull { agent ->
                text == agent.id || text == agent.name || text.startsWith("${agent.id} · ") ||
                    text.startsWith("${agent.name} · ")
            }?.id
    }
    if (id != null) {
        val builtIn = HARNESS_TITLES[id]
        val added = isAddedAgentId(id)
        val addedNames = if (added) {
            listOfNotNull(
                agents.firstOrNull { it.id == id }?.name?.trim()?.takeIf { it.isNotEmpty() },
                agentName(id),
            ).distinct()
        } else {
            emptyList()
        }
        if (text == id || (builtIn != null && text == builtIn) ||
            addedNames.any { text.equals(it, ignoreCase = true) }) {
            return "New session"
        }
        val prefix = when {
            text.startsWith("$id · ", ignoreCase = true) -> id
            added -> addedNames.firstOrNull { text.startsWith("$it · ", ignoreCase = true) }
            else -> null
        }
        if (prefix != null) {
            text = text.drop(prefix.length + 3)
        }
    }
    text = stripMarkdownMarks(text).trim()
    return text.ifEmpty { "Untitled session" }
}

private fun stripMarkdownMarks(text: String): String
{
    var result = text
    result = result.replace(Regex("`+"), "")
    result = result.replace(Regex("\\*\\*"), "")
    result = result.replace(Regex("(?m)^#+\\s*"), "")
    result = result.replace(Regex("\\s+"), " ")
    return result.trim()
}
