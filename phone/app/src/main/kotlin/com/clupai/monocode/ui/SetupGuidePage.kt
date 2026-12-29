package com.clupai.monocode.ui

import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.ExperimentalLayoutApi
import androidx.compose.foundation.layout.FlowRow
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.semantics.clearAndSetSemantics
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.heading
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.dp
import com.clupai.monocode.R
import com.clupai.monocode.model.SETUP_STARTERS
import com.clupai.monocode.model.SetupGuide
import com.clupai.monocode.ui.Type.semibold

@Composable
internal fun SetupIntro()
{
    Hint("Clupiler runs the coding agents on your computer. This phone starts them, shows their work and lets you answer.",
        style = Type.Subheadline)
}

@Composable
internal fun SetupHeading(title: String, muted: Boolean = false)
{
    Text(title, Modifier.semantics { heading() }, color = if (muted) Mono.TextMuted else Mono.Text, style = Type.Title3)
}

@Composable
private fun DoneStep(text: String)
{
    Row(
        Modifier.clearAndSetSemantics { contentDescription = "Done, $text" },
        horizontalArrangement = Arrangement.spacedBy(10.dp),
        verticalAlignment = Alignment.CenterVertically,
    ) {
        MonoIcon(R.drawable.ic_check, 20.dp, tint = Mono.Success)
        Text(text, style = Type.Body)
    }
}

@OptIn(ExperimentalLayoutApi::class)
@Composable
internal fun SetupGuidePage(ui: PhoneUi, guide: SetupGuide, notes: List<String>, bottom: Dp)
{
    val model = ui.model
    Refreshable(model, Modifier.fillMaxSize()) {
        Column(Modifier.fillMaxSize().testTag("setup-guide").verticalScroll(rememberScrollState())
            .padding(top = 8.dp, bottom = bottom)) {
            Column(Modifier.padding(horizontal = 20.dp), verticalArrangement = Arrangement.spacedBy(8.dp)) {
                FlowRow(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.SpaceBetween) {
                    Text("Set up Clupiler", Modifier.align(Alignment.CenterVertically).semantics { heading() },
                        style = Type.Title2.semibold)
                    TextTap("Skip setup", model::skipSetup, Modifier.testTag("setup-skip"), Mono.TextMuted)
                }
                SetupIntro()
            }
            for (note in notes) {
                NoteCard(note, ui::openMachines)
            }
            Column(Modifier.padding(20.dp), verticalArrangement = Arrangement.spacedBy(20.dp)) {
                guide.connected?.let { DoneStep(it) }
                val ready = guide.projects
                if (ready != null) {
                    DoneStep(ready)
                } else {
                    Column(verticalArrangement = Arrangement.spacedBy(10.dp)) {
                        SetupHeading("Open a project")
                        if (guide.mayAddProject) {
                            PrimaryButton("Add a project", true, ui::addSetupProject, Modifier.testTag("setup-add-project"))
                        } else {
                            Hint("Open a folder in Clupiler on your computer. It shows up here by itself.",
                                style = Type.Subheadline)
                        }
                    }
                }
                Column(verticalArrangement = Arrangement.spacedBy(10.dp)) {
                    SetupHeading("Send a first message", muted = ready == null)
                    if (ready != null) {
                        Hint("Pick one to start with. You can change it before you send it.", style = Type.Subheadline)
                        SETUP_STARTERS.forEachIndexed { index, starter ->
                            CardButton(starter.title, { model.openStarter(starter) },
                                Modifier.fillMaxWidth().testTag("setup-starter-$index"))
                        }
                    }
                }
            }
        }
    }
}
