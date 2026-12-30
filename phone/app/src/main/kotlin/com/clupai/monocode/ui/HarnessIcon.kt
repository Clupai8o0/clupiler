package com.clupai.monocode.ui

import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.Icon
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.res.painterResource
import androidx.compose.ui.semantics.clearAndSetSemantics
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.Dp
import com.clupai.monocode.R
import com.clupai.monocode.core.HostAgent
import com.clupai.monocode.core.agentName as coreAgentName

private val colored = mapOf(
    "claude" to R.drawable.harness_claude,
    "codex" to R.drawable.harness_codex,
    "antigravity" to R.drawable.harness_antigravity,
    "omp" to R.drawable.harness_omp,
)

private val plain = mapOf(
    "cursor" to R.drawable.harness_cursor,
    "grok" to R.drawable.harness_grok,
    "opencode" to R.drawable.harness_opencode,
    "pi" to R.drawable.harness_pi,
    "fx" to R.drawable.harness_fx,
    "hermes" to R.drawable.harness_hermes,
    "devin" to R.drawable.harness_devin,
)

/** The agent's mark, as on the Mac. An added or unknown agent gets its first letter on a neutral tile. */
@Composable
fun HarnessIcon(harness: String, size: Dp, modifier: Modifier = Modifier, agents: List<HostAgent> = emptyList())
{
    val own = colored[harness]
    val mark = plain[harness]
    if (own == null && mark == null) {
        val name = agentName(harness, agents)
        val letter = name.trim().firstOrNull()?.uppercaseChar()?.toString() ?: "?"
        val fontSize = with(LocalDensity.current) { (size * 0.58f).toSp() }
        Box(
            modifier.size(size).clip(RoundedCornerShape(size * 0.28f)).background(Mono.FillStrong)
                .semantics { contentDescription = name },
            contentAlignment = Alignment.Center,
        ) {
            Text(
                letter,
                Modifier.clearAndSetSemantics {},
                color = Mono.Text,
                fontSize = fontSize,
                fontWeight = FontWeight.SemiBold,
                maxLines = 1,
            )
        }
        return
    }
    Icon(
        painterResource(own ?: mark!!),
        contentDescription = null,
        modifier = modifier.size(size),
        tint = if (own != null) Color.Unspecified else Mono.Text,
    )
}

fun agentName(harness: String, agents: List<HostAgent> = emptyList()): String = coreAgentName(harness, agents)

fun effortName(value: String): String =
    if (value.lowercase() == "xhigh") "Extra high" else value.replaceFirstChar(Char::titlecase)
