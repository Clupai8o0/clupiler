package com.clupai.monocode.ui

import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.Icon
import androidx.compose.material3.ModalBottomSheet
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.produceState
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.res.painterResource
import androidx.compose.ui.semantics.clearAndSetSemantics
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.heading
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp
import com.clupai.monocode.R
import com.clupai.monocode.core.HostAgent
import com.clupai.monocode.core.RunningJob
import com.clupai.monocode.core.runningLabel
import com.clupai.monocode.ui.Type.medium
import kotlinx.coroutines.delay

@OptIn(ExperimentalMaterial3Api::class)
@Composable
internal fun RunningLine(jobs: List<RunningJob>, agents: List<HostAgent> = emptyList())
{
    // The chat removes this slot at zero, dismissing its sheet and cancelling its clock.
    var open by remember { mutableStateOf(false) }
    Row(
        Modifier.testTag("running-jobs").tap { open = true }
            .semantics { contentDescription = runningLabel(jobs.size) }
            .heightIn(min = 48.dp).padding(start = 21.dp, end = 8.dp),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(7.dp),
    ) {
        RunningDot(6.dp)
        Text("${jobs.size} running", Modifier.clearAndSetSemantics {}, style = Type.Footnote.medium, color = Mono.TextMuted)
    }
    if (open) {
        ModalBottomSheet(onDismissRequest = { open = false }, containerColor = Mono.Surface, contentColor = Mono.Text) {
            Row(
                Modifier.fillMaxWidth().padding(start = 20.dp, end = 12.dp, bottom = 8.dp),
                verticalAlignment = Alignment.CenterVertically,
            ) {
                Text("Background jobs", Modifier.weight(1f).semantics { heading() },
                    style = Type.Title2.copy(fontWeight = FontWeight.Bold))
                CloseButton({ open = false })
            }
            RunningRows(jobs, agents)
        }
    }
}

@Composable
private fun RunningRows(jobs: List<RunningJob>, agents: List<HostAgent> = emptyList())
{
    val now by produceState(System.currentTimeMillis()) {
        while (true) {
            delay(1000)
            value = System.currentTimeMillis()
        }
    }
    LazyColumn(
        Modifier.fillMaxWidth().padding(horizontal = 16.dp).panel(Mono.GroupShape, Mono.SurfaceRaised),
        contentPadding = PaddingValues(horizontal = 16.dp, vertical = 6.dp),
    ) {
        items(jobs, key = { it.id }) { job ->
            Row(
                Modifier.fillMaxWidth().padding(vertical = 9.dp).semantics(mergeDescendants = true) {},
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(12.dp),
            ) {
                val harness = job.harness
                if (harness != null) {
                    HarnessIcon(harness, 20.dp, agents = agents)
                } else {
                    val icon = if (job.kind == "shell") R.drawable.ic_terminal else R.drawable.ic_tool
                    Icon(painterResource(icon), contentDescription = null, modifier = Modifier.size(20.dp), tint = Mono.TextMuted)
                }
                Column(Modifier.weight(1f)) {
                    Text(job.name, style = Type.Subheadline)
                    Text(job.detail(now), style = Type.Footnote.copy(fontFeatureSettings = "tnum"), color = Mono.TextMuted)
                }
            }
        }
    }
}
