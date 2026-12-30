package com.clupai.monocode.model

import com.clupai.monocode.core.HostAgent
import com.clupai.monocode.core.HostModel
import com.clupai.monocode.core.ModelCatalog
import com.clupai.monocode.core.agentName
import org.junit.Assert.*
import org.junit.Test

class ModelDisplayTest
{
    private val catalog = ModelCatalog(
        models = mapOf("claude" to listOf(HostModel(id = "claude:opus", harness = "claude", name = "Opus 5.5"))),
    )

    @Test fun catalogNameWins()
    {
        assertEquals("Opus 5.5", modelDisplayName(catalog, "claude", "claude:opus"))
    }

    @Test fun tidiesTheIdWithoutACatalog()
    {
        assertEquals("Opus", modelDisplayName(null, "claude", "claude:opus"))
        assertEquals("Opus 5.5", modelDisplayName(null, "claude", "claude:opus-5-5"))
        assertEquals("Opus 5.5", modelDisplayName(null, "claude", "claude:claude-opus-5-5"))
        assertEquals("GPT 6.1 Sol", modelDisplayName(null, "codex", "codex:gpt-6.1-sol"))
        assertEquals("", modelDisplayName(null, "claude", null))
    }

    @Test fun sessionTitleDropsTheAgentAndMarkdown()
    {
        assertEquals("Fix sidebar", sessionDisplayTitle("Claude · **Fix** sidebar", "claude"))
        assertEquals("Run make now", sessionDisplayTitle("# Run `make`\n now", "claude"))
        assertEquals("Untitled session", sessionDisplayTitle("", "claude"))
        assertEquals("New session", sessionDisplayTitle("claude", "claude"))
        assertEquals("New session", sessionDisplayTitle("Claude Code", "claude"))
        assertEquals("New session", sessionDisplayTitle("Grok Build", "grok"))
        assertEquals("Claude", sessionDisplayTitle("Claude", "claude"))
        // Before the chat's agent is known.
        assertEquals("Fix sidebar", sessionDisplayTitle("codex · Fix sidebar", ""))
        assertEquals("New session", sessionDisplayTitle("Claude Code", ""))
        assertEquals("Untitled session", sessionDisplayTitle("", ""))
    }

    @Test fun addedAgentNamesPreferTheComputerThenTheId()
    {
        val agents = listOf(HostAgent("acp-kimi-code", "Their Agent"))
        assertEquals("Claude", agentName("claude", listOf(HostAgent("claude", "Not Claude"))))
        assertEquals("Kimi Code", agentName("acp-kimi-code"))
        assertEquals("Their Agent", agentName("acp-kimi-code", agents))
        assertEquals("new-one", agentName("new-one"))
        assertEquals("", agentName(""))
    }

    @Test fun addedAgentTitlesStripItsNameAndHidePlaceholders()
    {
        val agents = listOf(HostAgent("acp-kimi-code", "Their Agent"))
        assertEquals("Fix it", sessionDisplayTitle("Kimi Code · Fix it", "acp-kimi-code", agents))
        assertEquals("New session", sessionDisplayTitle("Kimi Code", "acp-kimi-code", agents))
        assertEquals("Fix it", sessionDisplayTitle("acp-kimi-code · Fix it", "acp-kimi-code", agents))
        assertEquals("Fix it", sessionDisplayTitle("Their Agent · Fix it", "acp-kimi-code", agents))
        assertEquals("New session", sessionDisplayTitle("Their Agent", "acp-kimi-code", agents))
        assertEquals("Fix it", sessionDisplayTitle("Their Agent · Fix it", "", agents))
        assertEquals("New session", sessionDisplayTitle("Their Agent", "", agents))
    }

    @Test fun effortIsFoundUnderEachAgentsName()
    {
        assertEquals("high", sessionEffort(mapOf("fast" to "true", "effort" to "high")))
        assertEquals("low", sessionEffort(mapOf("reasoningEffort" to "low")))
        assertEquals("medium", sessionEffort(mapOf("context" to "300k", "reasoning_effort" to "medium")))
        assertEquals("high", sessionEffort(mapOf("thinking" to "high")))
        assertEquals("max", sessionEffort(mapOf("variant" to "max")))
        assertEquals("high", sessionEffort(mapOf("thinking" to "true", "effort" to "high")))
        assertNull(sessionEffort(mapOf("thinking" to "false")))
        assertNull(sessionEffort(mapOf("fast" to "true")))
    }
}
